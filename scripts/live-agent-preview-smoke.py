#!/usr/bin/env python3
"""P6 离线 PTY 检查：真实 Pi CLI + 实际 LiveAgentView，本地控制器，不发送模型请求。"""
import fcntl
import json
import os
import pty
import select
import signal
import struct
import subprocess
import tempfile
import termios
import time
from pathlib import Path

repo = Path(__file__).resolve().parents[1]
(repo / ".pi/tasks").mkdir(parents=True, exist_ok=True)
extension = '''
import { writeFileSync } from "node:fs";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { LiveAgentView } from "REPO/src/ui/live-agent-view.ts";
export default function (pi) {
  pi.registerCommand("p6-view", { handler: async (args, ctx) => {
    const thread = { path: "/root/probe", parent: "/root", owner: "/root", type: "worker", state: "running", task: "中文测试任务", status: "本地控制器", createdAt: 0, updatedAt: 0 };
    const calls = [];
    let listener, revision = 0, view;
    const viewport = { scrollTop: 0, follow: true };
    const snapshot = () => ({ revision: revision++, generation: 1, messages: [
      { role: "assistant", content: [{ type: "text", text: Array.from({ length: 100 }, (_, i) => "记录 " + i).join("\\n\\n") }] },
      { role: "assistant", content: [{ type: "thinking", thinking: "私有推理内容" }, { type: "text", text: "紧凑模式尾部回答" }] },
      { role: "toolResult", toolCallId: "t1", toolName: "bash", content: [{ type: "text", text: "工具输出细节" }], isError: false, timestamp: 0 },
    ], assistant: null, tools: [
      { toolCallId: "nested", parentToolCallId: "t1", toolName: "read", args: { path: "nested.ts" }, state: "completed", result: { content: [{ type: "text", text: "嵌套输出细节" }] } },
      { toolCallId: "t1", toolName: "bash", args: { command: "npm test" }, state: "completed", durationMs: 1234, result: { content: [{ type: "text", text: "工具输出细节" }] } },
    ], inheritedCount: 0, thread: { ...thread } });
    const publish = () => listener?.(snapshot());
    await ctx.ui.custom((tui, theme, _keys, done) => {
      const service = {
        get: () => ({ ...thread }), list: () => [{ ...thread }],
        observeTranscript: async (_path, receive) => { listener = receive; return { snapshot: snapshot(), unsubscribe: () => { listener = undefined; } }; },
        steer: async (_path, message, _timeout, mode) => { calls.push(["steer", mode, message]); return { ...thread }; },
        acquireTakeover: () => { thread.takeover = true; calls.push(["acquire"]); publish(); return { ...thread }; },
        releaseTakeover: (_path, { notify }) => { delete thread.takeover; calls.push(["release", notify]); publish(); return { ...thread }; },
        requestPause: () => { calls.push(["pause"]); return { ...thread }; },
        interrupt: async () => {
          calls.push(["interrupt"]);
          if (thread.state !== "running") throw new Error("Only a working child may be paused");
          thread.state = "paused"; publish(); return { ...thread };
        },
        stop: async () => { calls.push(["stop"]); thread.state = "stopped"; publish(); return { ...thread }; },
      };
      view = new LiveAgentView(tui, theme, service, thread.path, viewport, (result) => {
        calls.push(["leave", result]); view.render(tui.terminal.columns); done();
      });
      const render = view.render.bind(view);
      view.render = (width) => {
        const lines = render(width);
        writeFileSync(args.trim(), JSON.stringify({ frame: lines.map(stripTerminalSequences).join("\\n"), calls, thread, viewport }));
        return lines;
      };
      return view;
    }, { overlay: true, overlayOptions: { width: "100%", maxHeight: "100%", row: 0, col: 0, margin: 0 } });
  } });
}
'''.replace('REPO', str(repo))

for mode in ('regular', 'fullscreen'):
    with tempfile.TemporaryDirectory(prefix='pi-p6-view-', dir=repo / '.pi/tasks') as directory:
        ext = Path(directory) / 'view.ts'
        ext.write_text(extension)
        state_file = Path(directory) / 'state.json'
        master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 30, 100, 0, 0))
        env = dict(os.environ, PI_CODING_AGENT_DIR=directory, TERM='xterm-256color', PI_OFFLINE='1')
        args = ['node', str(repo / 'node_modules/@earendil-works/pi-coding-agent/dist/cli.js'), '--no-session', '--no-extensions', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-approve', '--offline', '--provider', 'openai', '--model', 'gpt-4o-mini', '--api-key', 'unused-pty-smoke-key', '--tui-mode', mode, '-e', str(ext)]
        proc = subprocess.Popen(args, cwd=directory, env=env, stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
        os.close(slave)
        def drain(seconds):
            end = time.monotonic() + seconds
            data = bytearray()
            while time.monotonic() < end:
                if select.select([master], [], [], min(.1, max(0, end - time.monotonic())))[0]:
                    try:
                        chunk = os.read(master, 65536)
                    except OSError:
                        break
                    if not chunk:
                        break
                    data.extend(chunk)
            return bytes(data)
        def send(packet):
            os.write(master, packet)
            drain(.4)
            assert proc.poll() is None, f'{mode}: CLI exited'
            return json.loads(state_file.read_text())
        try:
            startup = drain(4)
            assert proc.poll() is None, startup[-1500:]
            os.write(master, f'/p6-view {state_file}\r'.encode())
            output = drain(1)
            assert state_file.exists(), output[-2000:]
            state = send(b'zjv 123')
            assert '引导 >' not in state['frame'] and '追加 >' not in state['frame']
            assert state['calls'] == []
            assert 'Thinking (collapsed)' in state['frame'] and '私有推理内容' not in state['frame']
            assert '✓ bash npm test · 1.2s' in state['frame'] and '工具输出细节' not in state['frame']
            assert '  ↳ ✓ read nested.ts' in state['frame'] and '嵌套输出细节' not in state['frame']
            assert state['frame'].count('nested.ts') == 1
            assert state['frame'].index('npm test') < state['frame'].index('nested.ts')
            state = send(b't')
            assert state['viewport'].get('detail') == 'full' and '视图:完整' in state['frame']
            assert '私有推理内容' in state['frame'] and '工具输出细节' in state['frame']
            assert '嵌套输出细节' in state['frame'] and '↳' in state['frame']
            state = send(b't')
            assert state['viewport'].get('detail') == 'compact' and '视图:紧凑' in state['frame']
            assert '私有推理内容' not in state['frame']
            state = send(b'l')
            top = state['viewport']['scrollTop']
            assert top > 0, (mode, state['viewport'], state['frame'])
            if mode == 'fullscreen':
                state = send(b'\x1b[<64;8;6M')
                assert state['viewport']['scrollTop'] < top and not state['viewport']['follow']
            state = send(b'\x1b[5~')
            assert state['viewport']['scrollTop'] < top, (mode, top, state['viewport'], state['frame'])
            send(b'l')
            state = send(b'T')
            assert state['thread'].get('takeover') is True and '接管中' in state['frame']
            send(b'\t')
            state = send('draftf 中文🙂'.encode())
            assert '引导 > draftf 中文🙂' in state['frame']
            for packet, prompt in [(b'\x14', '追加'), (b'\x1b[116;5u', '引导'), (b'\x1b\r', '追加')]:
                state = send(packet)
                assert f'{prompt} > draftf 中文🙂' in state['frame']
                assert not any(call[0] == 'steer' for call in state['calls'])
            send(b'\t')
            send(b'p')
            state = send(b's')
            assert '确认停止' in state['frame']
            state = send(b'\x1b')
            assert '已取消停止' in state['frame'] and state['thread'].get('takeover') is True
            send(b's')
            state = send(b'\x11')
            assert '已取消停止' in state['frame'] and not any(call[0] == 'leave' for call in state['calls'])
            for packet, count in [(b'\x18', 1), (b'\x1b[120;5u', 2)]:
                state = send(packet)
                assert sum(call[0] == 'interrupt' for call in state['calls']) == count
                assert state['thread']['state'] == 'paused'
            state = send(b'\x11')
            assert ['release', True] in state['calls'] and ['leave', 'main'] in state['calls']
            assert state['thread'].get('takeover') is not True
            assert not any(call[0] in ('steer', 'stop') for call in state['calls'])
            mouse_check = '、实际滚轮' if mode == 'fullscreen' else '（键盘滚动）'
            print(f'{mode}: 原生预览全屏、紧凑默认与 t 切换、乱序嵌套工具层级及完整输出、观察只读、PgUp{mouse_check}、接管输入、Ctrl+T/Ctrl+X 与 Alt+Enter、确认取消、主动释放 PASS', flush=True)
        finally:
            if proc.poll() is None:
                os.killpg(proc.pid, signal.SIGTERM)
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                os.killpg(proc.pid, signal.SIGKILL)
                proc.wait()
            os.close(master)
