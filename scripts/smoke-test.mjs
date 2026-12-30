import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf-8',
    ...options,
  });

  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      [`${command} ${args.join(' ')} failed with status ${result.status}`, result.stdout, result.stderr]
        .filter(Boolean)
        .join('\n')
    );
  }

  return result;
}

function initRepo(repoPath, repoName, authorEmail) {
  fs.mkdirSync(repoPath, { recursive: true });
  run('git', ['init'], { cwd: repoPath });
  run('git', ['config', 'user.name', 'Smoke Test'], { cwd: repoPath });
  run('git', ['config', 'user.email', authorEmail], { cwd: repoPath });
  run('git', ['remote', 'add', 'origin', `https://github.com/test/${repoName}.git`], { cwd: repoPath });

  fs.writeFileSync(path.join(repoPath, 'README.md'), `# ${repoName}\n`);
  run('git', ['add', 'README.md'], { cwd: repoPath });
  const commitDate = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  run('git', ['commit', '-m', `feat: seed ${repoName}`], {
    cwd: repoPath,
    env: {
      ...process.env,
      GIT_AUTHOR_DATE: commitDate,
      GIT_COMMITTER_DATE: commitDate,
    },
  });
}

function writeFakeGh(binDir) {
  const ghPath = path.join(binDir, 'gh');
  const script = `#!/usr/bin/env node
const args = process.argv.slice(2);
const getArgValue = (flag) => {
  const inline = args.find((arg) => arg.startsWith(flag + '='));
  if (inline) return inline.slice(flag.length + 1).replace(/^"|"$/g, '');
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
};

if (args[0] === 'search' && args[1] === 'prs') {
  const joined = args.join(' ');
  if (!joined.includes('author:smoke-user') || !joined.includes('author:smoke-bot')) {
    process.stderr.write('expected one search for every configured author\\n');
    process.exit(1);
  }
  const repoFull = getArgValue('--repo');
  const limit = Number(getArgValue('--limit') || '0');
  const repoName = repoFull.split('/')[1];
  const base = repoName === 'repo-one' ? 100 : repoName === 'repo-two' ? 200 : 300;
  const total = repoName === 'skip-me' ? 0 : 15;
  const results = Array.from({ length: Math.min(limit, total) }, (_, index) => ({
    number: base + index,
    url: 'https://github.com/' + repoFull + '/pull/' + (base + index),
    createdAt: '2026-03-30T10:' + String(index).padStart(2, '0') + ':00Z',
    repository: {
      name: repoName,
      nameWithOwner: repoFull
    }
  }));
  process.stdout.write(JSON.stringify(results));
  process.exit(0);
}

if (args[0] === 'pr' && args[1] === 'view') {
  const number = Number(args[2]);
  const repoFull = getArgValue('--repo');
  const repoName = repoFull.split('/')[1];
  process.stdout.write(JSON.stringify({
    number,
    title: 'PR ' + number,
    url: 'https://github.com/' + repoFull + '/pull/' + number,
    state: 'MERGED',
    createdAt: '2026-03-30T11:00:00Z',
    additions: number,
    deletions: 1,
    changedFiles: 1,
    commits: [{ oid: 'abc123' }],
    baseRefName: 'main',
    headRefName: 'feature-' + number,
    mergeable: 'MERGEABLE',
    reviews: [],
    labels: [],
    files: [{ path: 'README.md', additions: 1, deletions: 0 }],
    body: 'Synthetic PR for ' + repoName
  }));
  process.exit(0);
}

process.exit(1);
`;

  fs.writeFileSync(ghPath, script);
  fs.chmodSync(ghPath, 0o755);
}

const generatorScript = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'generate-rich-report.mjs');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'activity-report-'));
try {
  const authorEmail = 'smoke@example.com';
  const rootA = path.join(tempDir, 'Projects');
  const rootB = path.join(tempDir, 'Local Sites');
  const repoOne = path.join(rootA, 'repo-one');
  const repoTwo = path.join(rootB, 'repo-two');
  const excludedRepo = path.join(rootA, 'skip-me');
  const cacheFile = path.join(tempDir, 'activity-data.json');
  const prCacheFile = path.join(tempDir, 'activity-data-prs.json');
  const fakeBin = path.join(tempDir, 'bin');

  fs.mkdirSync(fakeBin, { recursive: true });
  initRepo(repoOne, 'repo-one', authorEmail);
  initRepo(repoTwo, 'repo-two', authorEmail);
  initRepo(excludedRepo, 'skip-me', authorEmail);
  writeFakeGh(fakeBin);

  run(
    process.execPath,
    [
      generatorScript,
      '--paths',
      `${rootA},${rootB}`,
      '--hours',
      '48',
      '--author',
      authorEmail,
      '--exclude',
      'skip-me',
      '--no-prs',
      '--cache-file',
      cacheFile,
    ],
    { cwd: tempDir }
  );

  const data = JSON.parse(fs.readFileSync(cacheFile, 'utf-8'));
  assert(data.commits.length === 2, `expected 2 commits, got ${data.commits.length}`);
  assert(Object.keys(data.repos).length === 2, `expected 2 repos, got ${Object.keys(data.repos).length}`);
  assert(data.repos['repo-one'], 'repo-one missing from generated data');
  assert(data.repos['repo-two'], 'repo-two missing from generated data');
  assert(!data.repos['skip-me'], 'excluded repo should not be present');
  assert(data.diagnostics.scan.configuredRoots.length === 2, 'configured scan roots not recorded');
  assert(data.diagnostics.scan.reposWithCommits === 2, 'reposWithCommits diagnostics incorrect');
  assert(data.diagnostics.scan.excludedRepos === 1, 'excludedRepos diagnostics incorrect');
  assert(data.diagnostics.prs.enabled === false, 'PR diagnostics should be disabled in no-prs mode');

  const rootC = path.join(tempDir, 'Dump Projects');
  const dumpRepo = path.join(rootC, 'repo-dumps');
  initRepo(dumpRepo, 'repo-dumps', authorEmail);
  fs.mkdirSync(path.join(dumpRepo, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dumpRepo, 'data', 'results', 'run'), { recursive: true });
  fs.writeFileSync(path.join(dumpRepo, 'src', 'app.js'), 'export const answer = 42;\n');
  fs.writeFileSync(
    path.join(dumpRepo, 'data', 'results', 'run', 'manifest.json'),
    `${'{"id":"memory"}\n'.repeat(250)}`
  );
  fs.writeFileSync(
    path.join(dumpRepo, 'data', 'results', 'run', 'probe.jsonl'),
    `${'{"hit":true}\n'.repeat(40)}`
  );
  fs.writeFileSync(
    path.join(dumpRepo, 'data', 'results', 'run', 'session_start.md'),
    `${'generated finding\n'.repeat(30)}`
  );
  fs.writeFileSync(
    path.join(dumpRepo, 'data', 'results', 'SUMMARY-keep.md'),
    'curated summary\n'
  );
  run(
    'git',
    [
      'add',
      'src/app.js',
      'data/results/run/manifest.json',
      'data/results/run/probe.jsonl',
      'data/results/run/session_start.md',
      'data/results/SUMMARY-keep.md',
    ],
    { cwd: dumpRepo }
  );
  const dumpDate = new Date(Date.now() - 15 * 60 * 1000).toISOString();
  run('git', ['commit', '-m', 'docs(eval): record generated dump'], {
    cwd: dumpRepo,
    env: {
      ...process.env,
      GIT_AUTHOR_DATE: dumpDate,
      GIT_COMMITTER_DATE: dumpDate,
    },
  });
  const dumpCache = path.join(tempDir, 'activity-data-dumps.json');
  run(
    process.execPath,
    [
      generatorScript,
      '--paths',
      rootC,
      '--hours',
      '48',
      '--author',
      authorEmail,
      '--no-prs',
      '--cache-file',
      dumpCache,
    ],
    { cwd: tempDir }
  );
  const dumpData = JSON.parse(fs.readFileSync(dumpCache, 'utf-8'));
  const dumpCommit = dumpData.commits.find(
    (commit) => commit.repo === 'repo-dumps' && commit.headline === 'docs(eval): record generated dump'
  );
  assert(dumpCommit, 'dump commit missing from generated data');
  assert(
    dumpCommit.stats.added === 2,
    `expected dump commit to count the source line and curated summary, got ${dumpCommit.stats.added}`
  );
  assert(
    dumpCommit.files.every(
      (file) =>
        file.file === 'src/app.js' || file.file === 'data/results/SUMMARY-keep.md'
    ),
    `dump files should be omitted from commit stats, got ${JSON.stringify(dumpCommit.files)}`
  );
  assert(
    dumpData.repos['repo-dumps'].additions === 3,
    `expected repo dump additions to count README, source, and summary only, got ${dumpData.repos['repo-dumps'].additions}`
  );

  const workEmail = 'work@example.com';
  const repoWork = path.join(rootA, 'repo-work');
  initRepo(repoWork, 'repo-work', workEmail);
  const multiAuthorCache = path.join(tempDir, 'activity-data-multi-author.json');

  run(
    process.execPath,
    [
      generatorScript,
      '--paths',
      rootA,
      '--hours',
      '48',
      '--author',
      `${authorEmail},${workEmail}`,
      '--exclude',
      'skip-me',
      '--no-prs',
      '--cache-file',
      multiAuthorCache,
    ],
    { cwd: tempDir }
  );

  const multiData = JSON.parse(fs.readFileSync(multiAuthorCache, 'utf-8'));
  assert(multiData.commits.length === 2, `expected 2 commits from both author emails, got ${multiData.commits.length}`);
  assert(multiData.repos['repo-one'], 'gmail-authored repo-one missing when filtering both emails');
  assert(multiData.repos['repo-work'], 'second-email repo-work missing from multi-author generate');
  assert(
    String(multiData.diagnostics.authorEmail).includes(workEmail),
    `diagnostics should list both author emails, got ${multiData.diagnostics.authorEmail}`
  );

  const botEmail = '12345+smoke-bot[bot]@users.noreply.github.com';
  const repoBot = path.join(rootA, 'repo-bot');
  initRepo(repoBot, 'repo-bot', 'stranger@example.com');
  fs.appendFileSync(path.join(repoBot, 'README.md'), '\nbot work\n');
  run('git', ['add', 'README.md'], { cwd: repoBot });
  const botDate = new Date(Date.now() - 20 * 60 * 1000).toISOString();
  run('git', ['commit', '-m', 'feat: bot work'], {
    cwd: repoBot,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'smoke-bot[bot]',
      GIT_AUTHOR_EMAIL: botEmail,
      GIT_COMMITTER_NAME: 'smoke-bot[bot]',
      GIT_COMMITTER_EMAIL: botEmail,
      GIT_AUTHOR_DATE: botDate,
      GIT_COMMITTER_DATE: botDate,
    },
  });
  const botCache = path.join(tempDir, 'activity-data-bot-author.json');
  run(
    process.execPath,
    [
      generatorScript,
      '--paths',
      rootA,
      '--hours',
      '48',
      '--author',
      botEmail,
      '--exclude',
      'skip-me',
      '--no-prs',
      '--cache-file',
      botCache,
    ],
    { cwd: tempDir }
  );
  const botData = JSON.parse(fs.readFileSync(botCache, 'utf-8'));
  assert(botData.commits.length === 1, `expected the GitHub App bot commit only, got ${botData.commits.length}`);
  assert(botData.commits[0].repo === 'repo-bot', 'bot commit came from the wrong repo');
  assert(botData.commits[0].headline === 'feat: bot work', `unexpected bot headline ${botData.commits[0].headline}`);

  const defaultBranch = run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoOne }).stdout.trim();
  run('git', ['checkout', '-b', 'agent/side-work'], { cwd: repoOne });
  fs.appendFileSync(path.join(repoOne, 'README.md'), '\nside work\n');
  run('git', ['add', 'README.md'], { cwd: repoOne });
  const sideDate = new Date(Date.now() - 30 * 60 * 1000).toISOString();
  run('git', ['commit', '-m', 'feat: side branch'], {
    cwd: repoOne,
    env: {
      ...process.env,
      GIT_AUTHOR_DATE: sideDate,
      GIT_COMMITTER_DATE: sideDate,
    },
  });
  run('git', ['checkout', defaultBranch], { cwd: repoOne });

  const branchCache = path.join(tempDir, 'activity-data-branches.json');
  run(
    process.execPath,
    [
      generatorScript,
      '--paths',
      rootA,
      '--hours',
      '48',
      '--author',
      authorEmail,
      '--exclude',
      'skip-me',
      '--no-prs',
      '--cache-file',
      branchCache,
    ],
    { cwd: tempDir }
  );

  const branchData = JSON.parse(fs.readFileSync(branchCache, 'utf-8'));
  const repoOneCommits = branchData.commits.filter(c => c.repo === 'repo-one');
  assert(
    repoOneCommits.length === 2,
    `expected commits from current branch and un-checked-out local branches, got ${repoOneCommits.length}`
  );

  run(
    process.execPath,
    [
      generatorScript,
      '--paths',
      `${rootA},${rootB}`,
      '--hours',
      '48',
      '--author',
      authorEmail,
      '--gh-author',
      'smoke-user,smoke-bot',
      '--pr-per-repo-limit',
      '50',
      '--cache-file',
      prCacheFile,
    ],
    {
      cwd: tempDir,
      env: {
        ...process.env,
        PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`,
        GH_TOKEN: 'smoke-token',
      },
    }
  );

  const prData = JSON.parse(fs.readFileSync(prCacheFile, 'utf-8'));
  assert(prData.prs.length === 30, `expected 30 PRs without a global cap, got ${prData.prs.length}`);
  assert(prData.diagnostics.prs.repoQueries === 3, `expected 3 repo queries, got ${prData.diagnostics.prs.repoQueries}`);
  assert(prData.diagnostics.ghAuthor === 'smoke-user,smoke-bot', `expected both PR authors, got ${prData.diagnostics.ghAuthor}`);
  assert(prData.diagnostics.prs.dedupedPullRequests === 30, 'deduped PR count incorrect');
  assert(prData.diagnostics.prs.perRepoLimit === 50, 'per-repo PR limit diagnostics incorrect');
  assert(prData.diagnostics.prs.possiblyTruncatedRepos.length === 0, 'unexpected PR truncation warning');

  const failingGh = `#!/usr/bin/env node
process.stderr.write('auth failed\\n');
process.exit(1);
`;
  fs.writeFileSync(path.join(fakeBin, 'gh'), failingGh);
  fs.chmodSync(path.join(fakeBin, 'gh'), 0o755);
  const failedCache = path.join(tempDir, 'activity-data-pr-auth-fail.json');
  const failedRun = spawnSync(
    process.execPath,
    [
      generatorScript,
      '--paths',
      `${rootA},${rootB}`,
      '--hours',
      '48',
      '--author',
      authorEmail,
      '--gh-author',
      'smoke-user',
      '--cache-file',
      failedCache,
    ],
    {
      cwd: tempDir,
      encoding: 'utf-8',
      env: {
        ...process.env,
        PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`,
        GH_TOKEN: 'smoke-token',
      },
    }
  );
  assert(failedRun.status !== 0, 'generator should refuse to publish when every PR search fails');
  assert(
    String(failedRun.stderr || failedRun.stdout || '').includes('Refusing to publish'),
    `expected a publish refusal, got stdout=${failedRun.stdout} stderr=${failedRun.stderr}`
  );
  assert(!fs.existsSync(failedCache), 'failed PR search must not write a report');
} finally {
  fs.rmSync(tempDir, { recursive: true, force: true });
}

console.log('Smoke test passed');

