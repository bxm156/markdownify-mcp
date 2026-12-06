/**
 * `preinstall` hook: runs setup.sh, which creates the project's Python .venv
 * with markitdown. It runs under plain Node before dependencies are
 * installed, so it may use only Node built-ins. execSync throws, and so
 * fails the install, only when the script exits non-zero.
 */
import { execSync } from 'child_process';

execSync('./setup.sh', { stdio: 'inherit' });
