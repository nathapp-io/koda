import { afterAll, describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { makeTempDirs } from '../../test/helpers/tmp';
import { ServiceError, launchdPlist, serviceNames, systemdUnit, validateSpec, type ServiceSpec } from './units';

const tmp = makeTempDirs();
afterAll(() => tmp.cleanup());
const SPEC: ServiceSpec = {
  user: 'koda-runner', userHome: '/home/koda-runner', runnerHome: '/home/koda-runner/.koda-runner',
  command: ['/usr/local/bin/koda-runner'], path: '/home/koda-runner/.bun/bin:/usr/local/bin:/usr/bin:/bin',
};

describe('systemdUnit (design §3.3, D105)', () => {
  test('User, KillMode=process, Restart=always, no restart on exit 2, reload is SIGHUP, --home before run', () => {
    expect(systemdUnit(SPEC)).toBe([
      '# Written by koda-runner install-service.',
      '[Unit]',
      'Description=Koda fleet runner',
      'After=network-online.target',
      'Wants=network-online.target',
      '',
      '[Service]',
      'Type=simple',
      'User=koda-runner',
      'WorkingDirectory=/home/koda-runner/.koda-runner',
      'Environment=HOME=/home/koda-runner',
      'Environment=PATH=/home/koda-runner/.bun/bin:/usr/local/bin:/usr/bin:/bin',
      'Environment=KODA_RUNNER_SUPERVISOR=systemd',
      'ExecStart=/usr/local/bin/koda-runner --home /home/koda-runner/.koda-runner run',
      'ExecReload=/bin/kill -HUP $MAINPID',
      '# nax jobs run detached: a stop or restart must leave them running so the next daemon readopts them.',
      'KillMode=process',
      'Restart=always',
      'RestartSec=5',
      '# Exit 2: the server refused this runner (key revoked, protocol too old); a restart cannot fix that.',
      'RestartPreventExitStatus=2',
      '',
      '[Install]',
      'WantedBy=multi-user.target',
      '',
    ].join('\n'));
  });
  test('a runner started from source runs bun with the entry file', () => {
    expect(systemdUnit({ ...SPEC, command: ['/home/u/.bun/bin/bun', '/repo/apps/runner/src/main.ts'] }))
      .toContain('ExecStart=/home/u/.bun/bin/bun /repo/apps/runner/src/main.ts --home /home/koda-runner/.koda-runner run');
  });
  // OPS-1: only launchd needs the exit-0 server stop; systemd's RestartPreventExitStatus=2 already covers it.
  test('AC-3: keeps RestartPreventExitStatus=2', () => {
    expect(systemdUnit(SPEC)).toContain('RestartPreventExitStatus=2');
  });
  // operator-actions US-008: a systemd runner restarts itself on an operator's request, so the unit says it is
  // supervised. A unit installed before this line existed reports no `restart` and is never restarted, until
  // `install-service` runs again.
  test('US-008 AC-1: the unit names its supervisor so the runner reports that it may restart itself', () => {
    expect(systemdUnit(SPEC).split('\n')).toContain('Environment=KODA_RUNNER_SUPERVISOR=systemd');
  });
});

describe('launchdPlist (design §3.3, D105)', () => {
  const plist = launchdPlist(SPEC);
  // OPS-1: a plain `<true/>` restarts the runner every 10 s after a server refusal; a dict with SuccessfulExit
  // false restarts it only on a failed exit.
  test('AC-1: KeepAlive is a dict whose SuccessfulExit is false', () => {
    expect(plist).toContain('<key>KeepAlive</key>\n  <dict>\n    <key>SuccessfulExit</key>\n    <false/>\n  </dict>');
  });
  test('AC-2: EnvironmentVariables maps KODA_RUNNER_SUPERVISOR to launchd next to HOME and PATH', () => {
    const envBlock = /<key>EnvironmentVariables<\/key>\n {2}<dict>\n([\s\S]*?)\n {2}<\/dict>/.exec(plist)?.[1] ?? '';
    expect(envBlock).toContain('<key>HOME</key>');
    expect(envBlock).toContain('<key>PATH</key>');
    expect(envBlock).toContain('<key>KODA_RUNNER_SUPERVISOR</key>\n    <string>launchd</string>');
  });
  test('UserName, AbandonProcessGroup, KeepAlive, the program arguments and the log file', () => {
    for (const fragment of [
      '<key>Label</key>\n  <string>dev.koda.runner</string>',
      '<key>UserName</key>\n  <string>koda-runner</string>',
      '<string>/usr/local/bin/koda-runner</string>\n    <string>--home</string>\n    <string>/home/koda-runner/.koda-runner</string>\n    <string>run</string>',
      '<key>AbandonProcessGroup</key>\n  <true/>',
      '<key>KeepAlive</key>\n  <dict>\n    <key>SuccessfulExit</key>\n    <false/>\n  </dict>',
      '<key>RunAtLoad</key>\n  <true/>',
      '<key>ThrottleInterval</key>\n  <integer>10</integer>',
      '<key>HOME</key>\n    <string>/home/koda-runner</string>',
      '<key>PATH</key>\n    <string>/home/koda-runner/.bun/bin:/usr/local/bin:/usr/bin:/bin</string>',
      '<key>StandardErrorPath</key>\n  <string>/home/koda-runner/.koda-runner/runner.log</string>',
    ]) expect(plist).toContain(fragment);
  });
  test.skipIf(process.platform !== 'darwin')('plutil accepts it', async () => {
    const file = join(await tmp.make('plist'), 'dev.koda.runner.plist');
    await writeFile(file, plist);
    const lint = Bun.spawnSync(['plutil', '-lint', file]);
    expect(lint.exitCode).toBe(0);
  });
});

describe('validateSpec (D105, Review focus 5)', () => {
  test('a clean spec passes unchanged', () => {
    expect(validateSpec(SPEC)).toEqual(SPEC);
  });
  // npm install: the entry lives under a scoped package, node_modules/@nathapp/koda-runner/dist/main.js.
  test('a runner installed from npm passes: @ is allowed in a path', () => {
    const npm = { ...SPEC, command: ['/home/u/.bun/bin/bun', '/home/u/.bun/install/global/node_modules/@nathapp/koda-runner/dist/main.js'] };
    expect(validateSpec(npm)).toEqual(npm);
    expect(systemdUnit(npm)).toContain('ExecStart=/home/u/.bun/bin/bun /home/u/.bun/install/global/node_modules/@nathapp/koda-runner/dist/main.js --home');
  });
  test.each([
    ['a user name with a capital', { user: 'Koda' }],
    ['a binary with an AppArmor variable', { command: ['/usr/@{HOME}/bin/bwrap'] }],
    ['a user name with a space', { user: 'koda runner' }],
    ['a runner home with a space', { runnerHome: '/home/koda runner/.koda-runner' }],
    ['a runner home with ..', { runnerHome: '/home/koda-runner/../root' }],
    ['a relative runner home', { runnerHome: 'koda-runner' }],
    ['a binary with a quote', { command: ["/usr/local/bin/koda'runner"] }],
    ['a binary with a $', { command: ['/usr/local/bin/$HOME'] }],
    ['a PATH with an empty entry', { path: '/usr/bin::/bin' }],
    ['a PATH with a relative entry', { path: '/usr/bin:bin' }],
    ['a PATH with a %', { path: '/usr/%h/bin' }],
    ['no command at all', { command: [] }],
  ])('%s is refused, never escaped', (_what, over) => {
    expect(() => validateSpec({ ...SPEC, ...over } as ServiceSpec)).toThrow(ServiceError);
  });
});

describe('serviceNames (#604)', () => {
  test('no name keeps the single-service names', () => {
    expect(serviceNames()).toEqual({
      name: null, systemdUnit: 'koda-runner.service', systemdUnitPath: '/etc/systemd/system/koda-runner.service',
      launchdLabel: 'dev.koda.runner', launchdPlistPath: '/Library/LaunchDaemons/dev.koda.runner.plist',
    });
  });
  test('a name suffixes the unit, the label and both paths', () => {
    expect(serviceNames('prod')).toEqual({
      name: 'prod', systemdUnit: 'koda-runner-prod.service', systemdUnitPath: '/etc/systemd/system/koda-runner-prod.service',
      launchdLabel: 'dev.koda.runner-prod', launchdPlistPath: '/Library/LaunchDaemons/dev.koda.runner-prod.plist',
    });
  });
  test.each(['', 'Prod', 'a b', '-prod', 'prod-', 'prod.x', '../x', 'a'.repeat(33)])('%p is refused', (name) => {
    expect(() => serviceNames(name)).toThrow(ServiceError);
  });
  test('the plist carries the named label', () => {
    expect(launchdPlist(SPEC, serviceNames('prod').launchdLabel)).toContain('<key>Label</key>\n  <string>dev.koda.runner-prod</string>');
  });
});
