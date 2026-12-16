# Glyph

## 下载与安装

在 [Releases](https://github.com/seanhsu-sy/Glyph/releases/latest) 页面下载最新版本：

- macOS（Apple 芯片）：`Glyph_<版本>_aarch64.dmg`
- Windows：`Glyph_<版本>_x64-setup.exe`

### macOS：首次打开提示「Apple 无法验证…」

Glyph 目前没有 Apple 开发者签名，也没有经过 Apple 公证，所以第一次打开时，macOS 会提示：

> Apple无法验证“Glyph”是否包含可能危害Mac安全或泄漏隐私的恶意软件。

这是系统对所有未公证应用的统一拦截。每台 Mac 只需按下面任一方法处理一次：

**方法一：系统设置**

1. 把 `Glyph.app` 从 DMG 拖进「应用程序」文件夹。
2. 双击打开 Glyph，出现上面的提示后点「完成」。
3. 打开「系统设置 → 隐私与安全性」，向下滚到「安全性」，在「已阻止使用“Glyph”」旁点「仍要打开」。
4. 输入登录密码，在弹出的窗口中再点「仍要打开」。

> macOS 15 及以后，右键点击「打开」已不能跳过这个提示，请使用上面的步骤。

**方法二：终端**

先把 `Glyph.app` 拖进「应用程序」，然后在「终端」中执行：

```bash
xattr -dr com.apple.quarantine /Applications/Glyph.app
```

之后即可正常双击打开。

如果提示「“Glyph”已损坏，无法打开」，可能是下载了 3.1.3 及更早的版本（这些版本的应用签名不完整），请改用最新版本；方法二同样可以解决。

---

# Tauri + React + Typescript

This template should help get you started developing with Tauri, React and Typescript in Vite.

## Recommended IDE Setup

- [VS Code](https://code.visualstudio.com/) + [Tauri](https://marketplace.visualstudio.com/items?itemName=tauri-apps.tauri-vscode) + [rust-analyzer](https://marketplace.visualstudio.com/items?itemName=rust-lang.rust-analyzer)
