// 通过 WMI 以脱离 Claude 进程树的方式启动 dev/repatch.js
const { execFileSync } = require('child_process');
const node = process.execPath;
const target = require('path').resolve(__dirname, 'repatch.js');
const cwd = require('path').resolve(__dirname, '..');
const q = (s) => s.replace(/'/g, "''");
const ps = "$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '\"" + q(node) + "\" \"" + q(target) + "\"'; CurrentDirectory = '" + q(cwd) + "' }; Write-Output ('return=' + $r.ReturnValue + ' pid=' + $r.ProcessId)";
const out = execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
console.log(out.trim());
