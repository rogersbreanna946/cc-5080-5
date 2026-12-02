// Run the full kernel verification suite and write outputs/verify-report.json.
// Usage: node scripts/verify.mjs [--quick]
import { runAudit } from '../src/verify/audit.js';

const quick = process.argv.includes('--quick');
try {
  const report = await runAudit({ quick });
  process.exit(report.failed ? 1 : 0);
} catch (err) {
  console.error('核对套件执行失败:', err);
  process.exit(2);
}
