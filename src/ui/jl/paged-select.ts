/**
 * `/scouts` 交互用的分页选择器。
 *
 * Pi 内置的 `ctx.ui.select` 会把全部选项一次渲染出来，没有滚动：从模型注册表列
 * 几十个模型时面板直接撑出屏幕。这里换成 pi-tui 的 SelectList（一屏
 * SELECT_PAGE_SIZE 项、超出滚动并显示位置），再补上 SelectList 自己不处理的
 * PgUp/PgDn 按屏翻页。自定义组件只在 TUI 模式可用，其他模式退回内置 select。
 */
import {
  DynamicBorder,
  type ExtensionContext,
  type ExtensionUIContext,
  type KeybindingsManager,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { type Component, Container, SelectList, type SelectItem, Text } from "@earendil-works/pi-tui";

/** 一屏显示的选项数；超出时滚动，PgUp/PgDn 一次翻这么多项。 */
export const SELECT_PAGE_SIZE = 10;

export function createPagedSelect(
  title: string,
  options: readonly string[],
  theme: Pick<Theme, "fg" | "bold">,
  keybindings: Pick<KeybindingsManager, "matches">,
  done: (choice: string | undefined) => void,
  requestRender: () => void = () => undefined,
): Component {
  const items: SelectItem[] = options.map((option) => ({ value: option, label: option }));
  const list = new SelectList(items, Math.min(items.length, SELECT_PAGE_SIZE), {
    selectedPrefix: (text) => theme.fg("accent", text),
    selectedText: (text) => theme.fg("accent", text),
    description: (text) => theme.fg("muted", text),
    scrollInfo: (text) => theme.fg("dim", text),
    noMatch: (text) => theme.fg("warning", text),
  });
  list.onSelect = (item) => done(item.value);
  list.onCancel = () => done(undefined);

  const paged = items.length > SELECT_PAGE_SIZE;
  const container = new Container();
  container.addChild(new DynamicBorder((text) => theme.fg("accent", text)));
  container.addChild(new Text(theme.fg("accent", theme.bold(title)), 1, 0));
  container.addChild(list);
  container.addChild(
    new Text(theme.fg("dim", `↑↓ 选择${paged ? " · PgUp/PgDn 翻页" : ""} · Enter 确认 · Esc 取消`), 1, 0),
  );
  container.addChild(new DynamicBorder((text) => theme.fg("accent", text)));

  return {
    render: (width) => container.render(width),
    invalidate: () => container.invalidate(),
    handleInput: (data) => {
      const step = keybindings.matches(data, "tui.select.pageDown")
        ? SELECT_PAGE_SIZE
        : keybindings.matches(data, "tui.select.pageUp")
          ? -SELECT_PAGE_SIZE
          : 0;
      if (step === 0) {
        list.handleInput(data);
      } else {
        // 没有过滤时 SelectList 的当前项就是 items 里的同一个对象；越界由 setSelectedIndex 收住。
        const current = list.getSelectedItem();
        list.setSelectedIndex((current === null ? 0 : items.indexOf(current)) + step);
      }
      requestRender();
    },
  };
}

/** 与 `ctx.ui.select` 同形的分页选择：TUI 用分页组件，RPC 等模式交给内置 select 协议。 */
export function pagedSelect(
  ui: ExtensionUIContext,
  // ExtensionMode 没有从主包根导出，改用字段类型推导。
  mode: ExtensionContext["mode"],
  title: string,
  options: string[],
): Promise<string | undefined> {
  if (mode !== "tui") {
    return ui.select(title, options);
  }
  return ui.custom<string | undefined>((tui, theme, keybindings, done) =>
    createPagedSelect(title, options, theme, keybindings, done, () => tui.requestRender()),
  );
}
