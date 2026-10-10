#!/usr/bin/env python3
"""Credential-free POSIX PTY smoke test. Run from the repo after npm install.

Uses real Pi/TUI regular and fullscreen modes, offline, with an unused dummy key.
No model prompts are submitted; temporary session/preferences are removed.
"""
import fcntl
import os
import pty
import re
import select
import signal
import struct
import subprocess
import tempfile
import termios
import time

repo = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ansi = re.compile(rb'\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)')
for mode in ('regular', 'fullscreen'):
  with tempfile.TemporaryDirectory(prefix='pi-nav-pty-') as home:
    os.mkdir(home + '/subagent-manager')
    open(home + '/subagent-manager/.import-offered', 'w').close()
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 30, 100, 0, 0))
    env = dict(os.environ, PI_CODING_AGENT_DIR=home, TERM='xterm-256color', PI_OFFLINE='1')
    args = ['node', repo + '/node_modules/@earendil-works/pi-coding-agent/dist/cli.js', '--no-session', '--no-extensions', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-approve', '--offline', '--provider', 'openai', '--model', 'gpt-4o-mini', '--api-key', 'unused-pty-smoke-key', '--tui-mode', mode, '-e', repo + '/src/index.ts']
    proc = subprocess.Popen(args, cwd=home, env=env, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
    os.close(slave)
    def drain(seconds=1):
      end = time.monotonic() + seconds
      chunk = bytearray()
      while time.monotonic() < end:
        if select.select([master], [], [], min(.1, max(0, end-time.monotonic())))[0]:
          try: data = os.read(master, 65536)
          except OSError: break
          if not data: break
          chunk.extend(data)
      return ansi.sub(b'', bytes(chunk)).decode('utf-8', 'replace')
    def send(data): os.write(master, data)
    try:
      start = drain(5)
      if proc.poll() is not None: raise RuntimeError('Pi exited during startup: ' + start[-2000:])
      # P6.3：空列表也必须能从主编辑器左键进入。先验证正向打开，再退出。
      send(b'\x1b[D'); idle = drain(.7)
      assert '任务中心' in idle and '没有匹配的任务' in idle, ('空列表左键没有打开任务中心', idle[-2000:])
      send(b'\x1b'); drain(.3)
      send(b'unfinished draft'); drain(.3)
      # Home 是编辑器行首；Ctrl+Home 属于宿主滚动。两个按键分开发送。
      send(b'\x1b[H'); drain(.2)
      send(b'\x1b[D'); draft = drain(.7)
      assert '任务中心' in draft and '没有匹配的任务' in draft, ('草稿起点左键没有打开任务中心', draft[-2000:])
      send(b'\x1b'); returned = drain(.5)
      assert 'unfinished draft' in returned, ('返回主编辑器后草稿丢失', returned[-2000:])
      send(b'\x03'); drain(.3)  # 只在返回主编辑器之后清草稿、执行命令。
      send(b'/agents tree\r'); tree = drain(.7)
      assert '任务中心' in tree and '没有匹配的任务' in tree, ('独立命令没有打开任务中心', tree[-2000:])
      if mode == 'fullscreen':
        # Kitty Ctrl+Shift+F search shortcut: it must not stack above navigation.
        send(b'\x1b[102;6u'); search = drain(.3)
        assert 'Search ' not in search, ('Host search stacked', search[-2000:])
      send(b'\x1b'); drain(.7)
      # Resize then re-enter; the host must not crash from oversized frames.
      fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack('HHHH', 18, 60, 0, 0)); os.kill(proc.pid, signal.SIGWINCH)
      drain(.4); send(b'/agents tree\r'); resized = drain(.7)
      assert proc.poll() is None, 'Exited after resize'
      assert '任务中心' in resized or 'Tab筛选' in resized, ('缩放后没有渲染任务中心', resized[-1000:])
      send(b'\x1b'); drain(.2)
      print(mode + ': 空列表左键入口、草稿往返保留、独立命令入口、缩放、全屏搜索抑制 PASS', flush=True)
    finally:
      os.killpg(proc.pid, signal.SIGTERM) if proc.poll() is None else None
      try: proc.wait(timeout=5)
      except subprocess.TimeoutExpired: os.killpg(proc.pid, signal.SIGKILL); proc.wait()
      os.close(master)
