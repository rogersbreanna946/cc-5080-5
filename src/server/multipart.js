// Minimal streaming-free multipart/form-data parser for the upload endpoint.
// Collects the body up to a cap; returns { fields: Map<string,string>, files: [{field,name,type,data}] }.
export function parseMultipart(buffer, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || '');
  if (!m) throw new Error('缺少 multipart boundary');
  const boundary = '--' + (m[1] || m[2]).trim();
  const delim = Buffer.from(boundary);
  const parts = [];
  let start = buffer.indexOf(delim);
  if (start < 0) throw new Error('multipart 边界未找到');
  start += delim.length;

  while (true) {
    // Skip CRLF after boundary.
    if (buffer[start] === 0x0d && buffer[start + 1] === 0x0a) start += 2;
    const headerEnd = buffer.indexOf(Buffer.from('\r\n\r\n'), start);
    if (headerEnd < 0) break;
    const headerText = buffer.slice(start, headerEnd).toString('utf8');
    const bodyStart = headerEnd + 4;
    const nextDelim = buffer.indexOf(Buffer.from('\r\n' + boundary), bodyStart);
    if (nextDelim < 0) break;
    const body = buffer.slice(bodyStart, nextDelim);

    const nameMatch = /name="([^"]*)"/i.exec(headerText);
    const fileMatch = /filename="([^"]*)"/i.exec(headerText);
    const typeMatch = /Content-Type:\s*([^\r\n]+)/i.exec(headerText);
    const name = nameMatch ? nameMatch[1] : '';
    if (fileMatch && fileMatch[1] !== '') {
      parts.push({
        field: name,
        filename: pathBase(fileMatch[1]),
        type: typeMatch ? typeMatch[1].trim() : 'application/octet-stream',
        data: body,
      });
    } else {
      parts.push({ field: name, value: body.toString('utf8') });
    }

    start = nextDelim + 2 + delim.length; // skip CRLF + boundary
    // End marker "--"
    if (buffer.slice(start, start + 2).toString() === '--') break;
  }
  const fields = new Map();
  const files = [];
  for (const p of parts) {
    if ('value' in p) fields.set(p.field, p.value);
    else files.push(p);
  }
  return { fields, files };
}

function pathBase(p) {
  return p.split(/[\\/]/).pop();
}

/** Read an IncomingMessage into a Buffer with a size cap. */
export function readBody(req, maxBytes = 2 * 1024 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) {
        reject(new Error(`上传内容超过上限 ${Math.round(maxBytes / 1048576)}MB`));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
