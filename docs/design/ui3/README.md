# UI 3.0 Aurora 效果图源文件

静态概念稿，**不是产品已实现界面**；仅依赖原生 HTML/CSS/JS，无外部字体、图标库或 CDN。

## 文件

| 文件 | 说明 |
|---|---|
| `build-pages.js` | 生成 7 个 HTML 页面（Node，无依赖） |
| `preview.css` | Aurora 设计系统 + 全部页面样式（浅/暗主题 token） |
| `icons.js` | 内联 SVG sprite（约 60 个线性图标） |
| `01-home.html` / `.png` | 首页 · 浅色 |
| `02-files.html` / `.png` | 我的文件 |
| `03-media.html` / `.png` | STRM 媒体库 |
| `04-organize.html` / `.png` | 影视整理 |
| `05-recycle.html` / `.png` | 回收站 |
| `06-home-dark.html` / `.png` | 首页 · 暗色 |
| `07-design-system.html` / `.png` | 设计系统总览 |

计划书：`docs/design/ui-3.0-plan.md`

## 重新生成

```powershell
# 生成 HTML
node docs/design/ui3/build-pages.js

# 用 Edge headless 截图（1920x1080）
$edge = 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'
$dir = (Resolve-Path 'docs\design\ui3').Path
Get-ChildItem $dir -Filter '*.html' | ForEach-Object {
  $png = [IO.Path]::ChangeExtension($_.FullName, '.png')
  $url = 'file:///' + ($_.FullName -replace '\\','/')
  & $edge --headless=new --disable-gpu --hide-scrollbars --force-device-scale-factor=1 --window-size=1920,1080 "--screenshot=$png" $url
}
```

> 截图仅用于评审；页面内数据均为演示数据，不代表真实账号内容。
