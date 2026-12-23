"""Prepare and reproduce a tested merge, without checking out upstream code."""
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

FORK = 'zhq4768/yuzuki-Memory'
SOURCE = 'gaigai315/yuzuki-Memory'
LOCK = '.github/yuzuki-base'
TEST = 'tests/mobile-editor-focus.test.mjs'
UI = 'ui/memory-window.js'
FILES = ('manifest.json', 'index.js', TEST)
VERSION = r'(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)'
STAMP = 'Yuzuki sync '
BOT = 'github-actions[bot]'
OLD_NOTICE = (
    '【分支】普通隐藏模式下，按新分支的保留数量恢复被插件隐藏的历史楼层。',
    '【发送】保护手动隐藏、系统提示和工具消息，修正重复过滤。',
    '【记忆】切换聊天时拦截旧任务写入，修复总结延迟设为 0 仍需等待的问题。',
    '【向量书】隔离不同聊天的书库，向量化失败时保留总结显示。',
)
BASE_NOTICE = '【优化】提升阿里云百炼重排和模型列表接口的 URL 兼容性，避免重复拼接路径。'


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def git(*args, data=None):
    result = subprocess.run(['git', *args], input=data, stdout=subprocess.PIPE, check=True)
    return result.stdout.decode('utf-8').rstrip('\n')


def blob(tree, path):
    return subprocess.check_output(['git', 'show', f'{tree}:{path}']).decode('utf-8')


def edit(tree, replacements):
    # The caller supplies a disposable index. No checkout or user worktree writes.
    git('read-tree', tree)
    for path, value in replacements.items():
        sha = git('hash-object', '-w', '--stdin', data=value.encode('utf-8'))
        git('update-index', '--add', '--cacheinfo', f'100644,{sha},{path}')
    return git('write-tree')


def once(text, old, new):
    require(text.count(old) == 1, '版本字段或公告格式改变，请手动核对。')
    return text.replace(old, new, 1)


def versions(tree, old, new):
    content = {p: blob(tree, p) for p in FILES}
    fields = [
        ('manifest.json', '"version": "{}"'),
        ('index.js', "const VERSION = '{}';"),
        (TEST, "release metadata and update notice describe version {}'"),
        (TEST, "assert.equal(manifest.version, '{}');"),
        (TEST, r"assert.match(indexSource, /const VERSION = '{}';/);"),
    ]
    for p, pattern in fields:
        def token(v):
            return pattern.format(v.replace('.', r'\.') if 'assert.match' in pattern else v)
        content[p] = once(content[p], token(old), token(new))
    return content


def version(tree):
    meta = json.loads(blob(tree, 'manifest.json'))
    require(meta['id'] == 'yuzuki_memory' and meta['js'] == 'index.js', '插件标识或入口变更。')
    return meta['version']


def next_version(current, remote):
    local = re.fullmatch(VERSION + r'-tt\.([1-9]\d*)', current, re.ASCII)
    other = re.fullmatch(VERSION, remote, re.ASCII)
    require(local and other, '无法识别版本号。')
    major, minor, patch, serial = map(int, local.groups())
    base = major, minor, patch
    target = max(base, tuple(map(int, other.groups())))
    return '.'.join(map(str, target)) + f'-tt.{serial + 1 if target == base else 1}'


BRAND = ('display_name', 'description', 'homepage')


def brand(text, meta):
    current = json.loads(text)
    for key in BRAND:
        def field(value):
            return json.dumps(key) + ': ' + json.dumps(value, ensure_ascii=False)
        text = once(text, field(current[key]), field(meta[key]))
    return text


def clean_metadata(head, base, upstream):
    # Undo only our own generated literals before the three-way merge. Never use
    # "ours"/"theirs" on an entire file. Unknown formats stop the job.
    changes = versions(head, version(head), version(base))
    orig = json.loads(blob(base, 'manifest.json'))
    incoming = json.loads(blob(upstream, 'manifest.json'))
    require(all(orig[k] == incoming[k] for k in BRAND), '原作名称、说明或地址改变，请手动核对。')
    changes['manifest.json'] = brand(changes['manifest.json'], orig)
    for path, indent in [(UI, 12), (TEST, 8)]:
        if OLD_NOTICE[0] not in blob(head, path):
            continue
        if BASE_NOTICE not in blob(base, path) or BASE_NOTICE in blob(upstream, path):
            continue
        old = ('\n' + ' ' * indent).join(f"'{item}'," for item in OLD_NOTICE)
        changes[path] = once(changes.get(path, blob(head, path)), old, f"'{BASE_NOTICE}',")
    return edit(head, changes)


def candidate(head, upstream):
    base = blob(head, LOCK).strip()
    require(re.fullmatch('[0-9a-f]{40}', base), '同步基线无效。')
    require(git('merge-base', head, upstream) == base, '上游历史或同步基线改变，请人工确认。')
    if base == upstream:
        return git('rev-parse', head + '^{tree}'), version(head)
    changed = git('diff', '--name-only', '--no-renames', '-z', base, upstream).split('\0')
    for path in changed:
        parts = path.lower().split('/')
        require(not any(p.startswith('.git') for p in parts), '上游更改了 Git 配置或自动化文件。')
    require(all(row.startswith(('100644 ', '100755 ')) for row in
                git('ls-tree', '-r', upstream).splitlines()), '存在链接或子模块，请手动检查。')
    before, after = version(base), version(upstream)
    new = next_version(version(head), after)
    require(tuple(map(int, before.split('.'))) <= tuple(map(int, after.split('.'))), '上游版本回退。')
    normalized = clean_metadata(head, base, upstream)
    temporary = git('commit-tree', normalized, '-p', head, '-m', 'Normalize fork version for merge')
    merge = subprocess.run(['git', 'merge-tree', '--write-tree', temporary, upstream],
                           stdout=subprocess.PIPE, check=False)
    if merge.returncode:
        raise ValueError('试合并有冲突或失败。保留当前分支与发布版本，请人工处理。')
    merged = merge.stdout.decode().splitlines()[0]
    local = json.loads(blob(head, 'manifest.json'))
    require(local['homepage'] == f'https://github.com/{FORK}',
            '更新地址变更，请人工确认。')
    changes = versions(merged, after, new)
    local['description'] = f'基于柚月の记忆 {after} 的非官方修复版，修复分支楼层隐藏与记忆同步问题。'
    changes['manifest.json'] = brand(changes['manifest.json'], local)
    changes[LOCK] = upstream + '\n'
    return edit(merged, changes), new


def note(message):
    print(message, flush=True)
    if os.getenv('GITHUB_STEP_SUMMARY'):
        with open(os.environ['GITHUB_STEP_SUMMARY'], 'a', encoding='utf-8') as out:
            print(message + '\n', file=out)


def release_exists(tag):
    return subprocess.run(['gh', 'release', 'view', tag, '-R', FORK],
                          stdout=subprocess.DEVNULL).returncode == 0


def ensure_release(sha, tag, upstream):
    # A publish API outage after atomic git push can be repaired on the next run.
    if not release_exists(tag):
        notes = (f'基于 [Yuzuki 原作](https://github.com/{SOURCE}/commit/{upstream}) 的非官方同步版。'
                 '保留 Tienchi 署名，遵循 [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/deed.zh-hans)。\n\n'
                 f'已通过离线回归。安装地址为 https://github.com/{FORK} ，已安装本分支的用户可直接在酒馆更新。'
                 f'\n\n[本次变动](https://github.com/{FORK}/compare/{sha}~1...{sha})')
        subprocess.run(['gh', 'release', 'create', tag, '--repo', FORK, '--verify-tag',
                        '--title', f'柚月の记忆 · 分支修复版 {tag}', '--notes', notes], check=True)
    note(f'[已发布 {tag}](https://github.com/{FORK}/releases/tag/{tag})')


def publish(head, upstream, tree, new):
    tag = 'v' + new
    if upstream == blob(head, LOCK).strip():
        require(git('log', '-1', '--format=%s', head) == STAMP + tag and
                git('rev-parse', head + '^2') == upstream and
                git('rev-parse', f'refs/tags/{tag}^{{commit}}') == head, '发布恢复校验未通过。')
        ensure_release(head, tag, upstream)
        return
    require(not git('ls-remote', '--refs', 'origin', 'refs/tags/' + tag), '同名标签已存在。')
    commit = git('commit-tree', tree, '-p', head, '-p', upstream, '-m', STAMP + tag)
    # Exact expected old main, empty expected tag, both refs or neither.
    git('push', '--atomic', '--force-with-lease=refs/heads/main:' + head,
        '--force-with-lease=refs/tags/' + tag + ':', 'origin',
        commit + ':refs/heads/main', commit + ':refs/tags/' + tag)
    ensure_release(commit, tag, upstream)


def check_tap(path):
    lines = Path(path).read_text(encoding='utf-8').splitlines()
    counts = {}
    for name in ('tests', 'pass', 'fail', 'cancelled', 'skipped', 'todo'):
        values = [s for s in lines if re.fullmatch(fr'# {name} [0-9]+', s)]
        require(len(values) == 1, '测试汇总缺失或重复。')
        counts[name] = int(values[0].split()[-1])
    require(counts['tests'] == counts['pass'] >= 582 and
            not any(counts[k] for k in ('fail', 'cancelled', 'skipped', 'todo')),
            '回归没有全部通过，禁止发布。')
    note(f"离线测试通过 {counts['pass']} 项，未跳过。")


def main(action):
    require(action in ('prepare', 'publish'), '无效操作。')
    require(os.environ['GITHUB_REPOSITORY'] == FORK and os.environ['GITHUB_REF'] == 'refs/heads/main',
            '只允许指定仓库 main 运行。')
    head = git('rev-parse', 'HEAD')
    require(head == os.environ['GITHUB_SHA'] == git('ls-remote', 'origin', 'refs/heads/main').split()[0],
            '本仓库已有新提交，请重新检查。')
    # Finish a previously tested release before starting another, even when
    # the author has pushed a new version during a GitHub API outage.
    tag = 'v' + version(head)
    recover = git('log', '-1', '--format=%s', head) == STAMP + tag and not release_exists(tag)
    if recover:
        upstream = blob(head, LOCK).strip()
    else:
        git('fetch', '--no-tags', f'https://github.com/{SOURCE}.git', 'refs/heads/main')
        upstream = git('rev-parse', 'FETCH_HEAD')
    tree, new = candidate(head, upstream)
    require(re.fullmatch(VERSION + r'-tt\.[1-9]\d*', new, re.ASCII), '分支版本无效。')
    if action == 'publish':
        require(tree == os.environ['TESTED_TREE'] and upstream == os.environ['TESTED_UPSTREAM'],
                '代码在测试期间变动，停止发布。')
        publish(head, upstream, tree, new)
        return
    changed = upstream != blob(head, LOCK).strip()
    run = changed or recover or os.environ['GITHUB_EVENT_NAME'] != 'schedule'
    with open(os.environ['GITHUB_OUTPUT'], 'a', encoding='utf-8') as out:
        print(f'upstream={upstream}\ntree={tree}\ntest={int(run)}\npublish={int(changed or recover)}', file=out)
    status = '待测试合并' if changed else ('待恢复发布' if recover else '已同步，无需发布')
    note(f'### {status} · v{new}\n\n[原作 {upstream[:8]}](https://github.com/{SOURCE}/commit/{upstream})')
    if run:
        dst = Path(os.environ['RUNNER_TEMP']) / 'candidate'
        dst.mkdir()
        git('read-tree', tree)
        git('checkout-index', '-a', '--prefix=' + dst.as_posix() + '/')


if __name__ == '__main__':
    os.environ.update(GIT_AUTHOR_NAME=BOT, GIT_COMMITTER_NAME=BOT,
                      GIT_AUTHOR_EMAIL='41898282+github-actions[bot]@users.noreply.github.com',
                      GIT_COMMITTER_EMAIL='41898282+github-actions[bot]@users.noreply.github.com')
    with tempfile.TemporaryDirectory() as temp:
        os.environ['GIT_INDEX_FILE'] = str(Path(temp) / 'index')
        try:
            if sys.argv[1] == 'check-tap':
                check_tap(sys.argv[2])
            else:
                main(sys.argv[1])
        except (ValueError, subprocess.CalledProcessError) as exc:
            note('### 自动同步已停止\n\n' + (str(exc) if isinstance(exc, ValueError)
                else '请查看失败步骤。Git 推送已完成时，下次运行将重试创建发布页。'))
            sys.exit(1)
