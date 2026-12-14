#!/usr/bin/env python3
"""Inspect the Git index, optional commit history and optional web build."""
from argparse import ArgumentParser
from base64 import b64encode, urlsafe_b64encode
from ipaddress import ip_address
from pathlib import Path, PurePosixPath
from urllib.parse import quote, quote_plus, urlsplit
import html
import json
import os
import re
import subprocess

ROOT = Path(__file__).resolve().parents[1]
TOP = {
    '.gitignore', 'AGENTS.md', 'README.md', 'LICENSE', 'config.example.json',
    'package.json', 'package-lock.json', 'tsconfig.json', 'docs/AI-REDACTION.md',
    'deploy/maid-bot.service', 'deploy/maid-panel-auth.service', 'deploy/panel.env.example',
    'frontend/index.html', 'frontend/README.md', 'frontend/NEXTUI-TEMPLATE-LICENSE.txt',
    'frontend/package.json', 'frontend/package-lock.json', 'frontend/tsconfig.json',
    'frontend/vite.config.ts', 'frontend/playwright.config.ts',
    'frontend/tests/browser/feature-navigation.ts', 'scripts/install-web.mjs',
    'scripts/nginx-panel-cookie.conf', 'scripts/selftest.ts', 'scripts/e2e-fake-onebot.ts',
    'scripts/test-workspace.ts', 'scripts/audit-release.py',
}
SOURCE_PATH = re.compile(r'(?:src/[\w/.-]+\.ts|frontend/src/[\w/.-]+\.(?:ts|tsx|css))$')
TEST_PATH = re.compile(r'(?:(?:frontend/)?tests/(?:browser/)?[\w.-]+\.(?:test|spec)\.ts|scripts/[\w.-]+-test\.ts)$')
BUILD_PATH = re.compile(r'(?:index\.html|assets/[A-Za-z0-9_.-]+\.(?:js|css))$')
CREDENTIAL = re.compile(
    r'(?i)-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-[a-z0-9_-]{16,}|gh[pousr]_[a-z0-9]{20,}'
    r'|github_pat_[a-z0-9_]{20,}|AKIA[A-Z0-9]{16}|eyJ[a-z0-9_-]{16,}\.[a-z0-9_-]{10,}\.[a-z0-9_-]{10,})\b'
)
MACHINE_PATH = re.compile(r'(?i)(?:/ro[o]t/|/home/[a-z0-9_.-]+/|/Users/[a-z0-9_.-]+/|[A-Z]:\\Users\\)')
URL = re.compile(r'\b(?:https?|wss?)://[^\s\x27"`<>\\\])]+', re.I)
PUBLIC_HOSTS = {
    'api-docs.deepseek.com', 'api.deepseek.com', 'cnmeme.wiki', 'github.com',
    'gchat.qpic.cn', 'c2cpicdw.qpic.cn', 'multimedia.nt.qq.com.cn', 'p.qlogo.cn', 'q1.qlogo.cn',
    'mermaid.ink', 'raw.githubusercontent.com', 'registry.npmjs.org', 'www.w3.org', 'react.dev',
}
EXAMPLE_HOSTS = {'example.com','example.net','example.org','localhost'}
SECRET_FIELDS = {'accesstoken', 'apikey', 'password', 'secret', 'token', 'clientsecret', 'privatekey'}

def git(*args):
    return subprocess.check_output(['git', '-C', ROOT, *args])

def path_allowed(path):
    p = PurePosixPath(path)
    return not p.is_absolute() and not any(x.startswith('.') for x in p.parts if x != '.gitignore') and (
        path in TOP or SOURCE_PATH.fullmatch(path) or TEST_PATH.fullmatch(path)
    )

def configured_values(path):
    """Build a private comparison set in memory. Never return these values in diagnostics."""
    data = json.loads(path.read_text(encoding='utf-8'))
    values = set()
    def add(value, length=5):
        if isinstance(value, str) and len(value) >= length:
            values.add(value)
    def walk(value):
        if isinstance(value, dict):
            for k, v in value.items():
                key = k.casefold()
                if key in SECRET_FIELDS:
                    add(v, 6)
                if key in {'primaryid', 'secondaryid'}:
                    add(v)
                if key in {'selfids', 'masterids'} and isinstance(v, list):
                    for item in v:
                        add(str(item))
                if key in {'wsurl', 'httpurl', 'baseurl'} and isinstance(v, str):
                    u = urlsplit(v)
                    if u.hostname and u.hostname not in PUBLIC_HOSTS | EXAMPLE_HOSTS | {'127.0.0.1', '::1'}:
                        add(u.hostname)
                        add(v)
                    add(u.username)
                    add(u.password)
                    add(u.query)
                if key in {'systemprompt', 'groupproactive', 'privateproactive'}:
                    add(v, 12)
                    if isinstance(v, str):
                        for line in v.splitlines():
                            add(line.strip(), 20)
                walk(v)
        elif isinstance(value, list):
            for item in value:
                walk(item)
    walk(data)
    return values

def make_private_matcher(values):
    terms = set()
    for value in values:
        if len(value) < 3:
            continue
        raw = value.encode()
        variants = {
            value, quote(value, safe=''), quote_plus(value, safe=''), html.escape(value),
            json.dumps(value, ensure_ascii=True)[1:-1], json.dumps(value, ensure_ascii=False)[1:-1],
            b64encode(raw).decode().rstrip('='), urlsafe_b64encode(raw).decode().rstrip('='),
            ''.join(f'%{byte:02X}' for byte in raw),
        }
        for v in variants:
            escaped = re.escape(v)
            if value.isascii() and value.isdecimal():
                # Avoid treating a digit sequence inside a long hash as an account or a short key.
                edges = r'[0-9A-Za-z]'
                escaped = f'(?<!{edges}){escaped}(?!{edges})'
            terms.add(escaped)
    if not terms:
        return None
    return re.compile('|'.join(sorted(terms, key=lambda x: (-len(x), x))), re.I)


def public_host(host):
    try:
        return ip_address(host).is_loopback
    except ValueError:
        return host in PUBLIC_HOSTS | EXAMPLE_HOSTS or host.endswith((
            '.test', '.invalid', '.example', '.example.com', '.example.net', '.example.org', '.localhost'
        ))

def config_errors(text):
    c = json.loads(text)
    errors = set()
    def check_empty(d):
        if isinstance(d, dict):
            for k, v in d.items():
                if k.casefold() in SECRET_FIELDS and v != '':
                    errors.add('示例配置含凭据')
                check_empty(v)
        elif isinstance(d, list):
            for item in d:
                check_empty(item)
    check_empty(c)
    expected_roles = {'primaryId': '', 'secondaryId': '', 'dualEnabled': False}
    bot, llm, vision, onebot = (c[key] for key in ('bot', 'llm', 'vision', 'onebot'))
    if (bot['selfIds'] or bot['masterIds'] or bot['masterRoles'] != expected_roles or bot['globalAutoReply'] is not False
        or re.search(r'\d{5,}', json.dumps(c['persona'], ensure_ascii=False))):
        errors.add('示例配置含身份号码或已启用自动回复')
    if (llm['baseUrl'] or llm['model'] or llm['profiles'] or llm['fallback']['baseUrl']
        or llm['fallback']['model'] or llm['mock'] is not True or vision['baseUrl'] or vision['model']):
        errors.add('示例配置含模型地址或档案')
    if c['panel']['host'] != '127.0.0.1' or c['storage']['dataDir'] != './data' or c['render']['mermaid'] is not False:
        errors.add('示例配置的监听、存储或第三方渲染默认值不安全')
    for k, scheme in [('wsUrl', 'ws'), ('httpUrl', 'http')]:
        u = urlsplit(onebot[k])
        if u.hostname != '127.0.0.1' or u.scheme != scheme or u.username or u.password or u.query or u.fragment:
            errors.add('示例中的 OneBot 地址必须为本机且无鉴权参数')
    return errors

def scan(path, raw, private):
    try:
        if b'\0' in raw or len(raw) > 3_000_000:
            raise ValueError()
        text = raw.decode('utf-8')
    except ValueError:
        return {'文件不是允许大小内的 UTF-8 文本'}
    fail = set()
    if private and private.search(text):
        fail.add('命中私有对照，检查本文及其编码变体')
    tokens = [
        m for m in CREDENTIAL.finditer(text)
        if not (TEST_PATH.fullmatch(path) and re.fullmatch(r'sk-testSecret[0-9A-Za-z_-]*', m[0]))
    ]
    if tokens:
        fail.add('疑似凭据')
    if MACHINE_PATH.search(text):
        fail.add('包含本机绝对路径')
    is_test = bool(TEST_PATH.fullmatch(path) or path == 'scripts/selftest.ts')
    for match in URL.finditer(text):
        value = match[0].rstrip('.,;:')
        if '${' in value or value in ('http://', 'https://', 'ws://', 'wss://'):
            continue
        try:
            u = urlsplit(value)
        except ValueError:
            if not is_test:
                fail.add('静态网络地址格式无效')
            continue
        if u.username or u.password:
            if not is_test:
                fail.add('网络地址包含凭据')
        lock_path = path in {'package-lock.json','frontend/package-lock.json'}
        funding = lock_path and u.hostname in {'opencollective.com', 'tidelift.com'}
        if u.hostname and not public_host(u.hostname.rstrip('.')) and not is_test and not funding:
            fail.add('网络地址未在公开依赖清单中')
        if u.hostname and u.hostname.rstrip('.') in {'github.com','raw.githubusercontent.com'} and not is_test:
            if not (lock_path or u.path in {'/botuniverse/onebot-11','/Siumauricio/nextui-dashboard-template'} or
                    u.path == '/thawline/dsh-memewiki' or u.path.startswith('/thawline/dsh-memewiki/')):
                fail.add('Git 仓库地址未在公开依赖清单中')
    if path == 'config.example.json':
        try:
            fail.update(config_errors(text))
        except (ValueError, KeyError, TypeError):
            fail.add('示例配置结构无效')
    if path in {'package-lock.json','frontend/package-lock.json'}:
        lock = json.loads(text)
        for name, item in lock.get('packages', {}).items():
            if not name:
                continue
            if item.get('inBundle') is True and '/node_modules/' in name:
                continue
            u = urlsplit(item.get('resolved', ''))
            if u.scheme != 'https' or u.hostname != 'registry.npmjs.org' or u.query or u.fragment or not item.get('integrity'):
                fail.add('锁文件包含非公开 npm 依赖或缺少完整性校验')
    return fail

def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument('--private-config', type=Path, help='optional local runtime config for private comparisons')
    parser.add_argument('--private-terms', type=Path, help='optional external file with one private value per line')
    parser.add_argument('--history', action='store_true', help='scan all blobs reachable from Git refs')
    parser.add_argument('--web', type=Path, help='also scan a generated web directory')
    args = parser.parse_args()
    values = configured_values(args.private_config) if args.private_config else set()
    if args.private_terms:
        values.update(x.strip() for x in args.private_terms.read_text(encoding='utf-8').splitlines() if x.strip())
    private = make_private_matcher(values)
    errors = set()
    seen = set()
    counts = {'index and history': 0, 'web': 0}
    def tracked(items):
        for item in items.split(b'\0'):
            if not item:
                continue
            meta, raw_name = item.split(b'\t', 1)
            mode, middle, last = meta.decode().split()
            sha = last if middle == 'blob' else middle
            path = os.fsdecode(raw_name)
            if private and private.search(path):
                errors.add(('<私有命名路径>', '路径中含私有标识'))
                continue
            if not path_allowed(path) or mode not in {'100644','100755'} or (middle != 'blob' and last != '0'):
                errors.add((path if path_allowed(path) else '<未允许的路径>', '路径或文件类型不允许进入发布仓库'))
                continue
            if (path,sha) not in seen:
                seen.add((path,sha))
                counts['index and history'] += 1
                errors.update((path, problem) for problem in scan(path, git('cat-file','blob',sha), private))
    tracked(git('ls-files','-z','--stage'))
    if not counts['index and history']:
        parser.error('Git 索引为空，先将审核过的源文件加入索引')
    if args.history:
        for commit in git('rev-list','--all').decode().splitlines():
            tracked(git('ls-tree','-rz','--full-tree',commit))
    if args.web:
        if args.web.is_symlink() or not (args.web/'index.html').is_file():
            parser.error('构建目录缺少普通网页入口')
        for f in sorted(args.web.rglob('*')):
            name = f.relative_to(args.web).as_posix()
            if f.is_dir() and not f.is_symlink() and name == 'assets':
                continue
            if f.is_symlink() or not f.is_file() or not BUILD_PATH.fullmatch(name):
                errors.add(('<未允许的构建路径>', '构建产物包含额外文件或链接'))
                continue
            counts['web'] += 1
            errors.update(('web/'+name, problem) for problem in scan(name, f.read_bytes(), private))
    for file, problem in sorted(errors):
        print(f'{file}  {problem}')
    print(f"已检查 {counts['index and history']} 项 Git 内容和 {counts['web']} 个网页构建文件。发现 {len(errors)} 类问题。")
    return bool(errors)

if __name__ == '__main__':
    raise SystemExit(main())
