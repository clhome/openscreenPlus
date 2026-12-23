import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { execFileSync } from 'node:child_process';

const ROOT = process.cwd();
const PKG_PATH = path.join(ROOT, 'package.json');
const LOCK_PATH = path.join(ROOT, 'package-lock.json');

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function runGit(args, options = {}) {
  return execFileSync('git', args, {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: options.capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
  });
}

function tagExists(tagName) {
  const out = runGit(['tag', '-l', tagName], { capture: true }).trim();
  return out === tagName;
}

function writeJsonLf(filePath, data) {
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

async function main() {
  if (!fs.existsSync(PKG_PATH)) {
    console.error('错误：未在当前目录找到 package.json');
    process.exit(1);
  }

  const pkg = JSON.parse(fs.readFileSync(PKG_PATH, 'utf8'));
  const currentVersion = pkg.version;

  console.log(`\n当前版本号: ${currentVersion}`);

  const rl = readline.createInterface({ input, output });
  try {
    const rawInput = (await rl.question('请输入新版本号 (例如 1.0.4): ')).trim();
    if (!rawInput) {
      console.log('已取消：未输入版本号。');
      return;
    }

    // 兼容用户误带前缀 v/V 的输入
    const newVersion = rawInput.replace(/^[vV]/, '');
    if (!SEMVER_RE.test(newVersion)) {
      console.error(`错误：版本号 "${rawInput}" 格式不合法，请输入类似 1.0.4 的 SemVer 版本号。`);
      process.exit(1);
    }

    const tagName = `v${newVersion}`;
    if (tagExists(tagName)) {
      console.error(`错误：Git Tag "${tagName}" 已存在，请更换版本号。`);
      process.exit(1);
    }

    if (newVersion === currentVersion) {
      const confirmSame = (await rl.question(`新版本号与当前版本相同 (${currentVersion})，仍要继续创建 tag ${tagName} 吗？(y/N): `))
        .trim()
        .toLowerCase();
      if (confirmSame !== 'y' && confirmSame !== 'yes') {
        console.log('已取消。');
        return;
      }
    }

    // 1. 更新 package.json（以及 package-lock.json 如果存在）
    const filesToStage = [];
    if (newVersion !== currentVersion) {
      pkg.version = newVersion;
      writeJsonLf(PKG_PATH, pkg);
      filesToStage.push('package.json');
      console.log(`已更新 package.json -> ${newVersion}`);

      if (fs.existsSync(LOCK_PATH)) {
        const lock = JSON.parse(fs.readFileSync(LOCK_PATH, 'utf8'));
        lock.version = newVersion;
        if (lock.packages && lock.packages['']) {
          lock.packages[''].version = newVersion;
        }
        writeJsonLf(LOCK_PATH, lock);
        filesToStage.push('package-lock.json');
        console.log(`已更新 package-lock.json -> ${newVersion}`);
      }

      // 2. 提交版本变更
      runGit(['add', ...filesToStage]);
      runGit(['commit', '-m', `chore(release): ${tagName}`]);
    }

    // 3. 创建带 v 前缀的 Annotated Tag
    runGit(['tag', '-a', tagName, '-m', `Release ${tagName}`]);
    console.log(`\n✅ 已成功更新版本并创建 Tag: ${tagName}`);

    // 4. 询问是否立即推送到远程仓库
    const pushAnswer = (await rl.question(`是否立即推送提交与 Tag (${tagName}) 到远程仓库？(y/N): `))
      .trim()
      .toLowerCase();

    if (pushAnswer === 'y' || pushAnswer === 'yes') {
      runGit(['push']);
      runGit(['push', 'origin', tagName]);
      console.log(`🚀 已推送至远程，Tag ${tagName} 发布完成！`);
    } else {
      console.log('\n如需稍后推送，请手动执行：');
      console.log(`  git push && git push origin ${tagName}`);
    }
  } finally {
    rl.close();
  }
}

main().catch((err) => {
  console.error('Release 执行失败:', err.message || err);
  process.exit(1);
});
