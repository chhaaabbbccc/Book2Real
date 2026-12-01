# 可点元素与“找到画面”说明

## 1. 这次改了什么

### 1.1 可点元素在画面里可见

- 读者页：每个 `spot.box` 现在渲染成 **bbox 覆盖层**（虚线/实线圆角框 + 中心点），不再只是一个小圆点。框的大小就是命中区域。
- 影片页：暂停/拖动时，当前帧所有可点元素都会画出半透明圆角框 + 名称标签；播放时画布淡出，暂停再出现。
- 点击画布时，如果有多个框重叠（例如狗和狗嘴里的卡片），按 **面积从小到大** 命中，优先选小对象。

### 1.2 可点元素清单

- 读者页右上角“可点元素 N”打开清单：默认“本页”，可切“全书”查看全部 34 条并按页分组；点一行会关闭清单、跳到对应页并定位到对应框。
- 影片页“可点元素 N”打开清单：默认“本帧”，可切“全书”查看全部条目并按页分组；点一行会暂停、跳到该段中点并高亮。
- 没有元素的页/帧会明确显示“这一页/这一帧没有预标注的可点元素”，不再让用户猜。

### 1.3 “找到画面”更准

1. 先匹配 `data/books/<id>/book.json` 的官方 50 条 query 脚本（`text` / `scene_query` / `text_query` / `click.target`）。
2. 命中后用脚本里的 `page` 锁页，再在该页的 segment 里按文本/spot/OCR 选一镜。
3. 如果 query 里明确点名了 spot（如“花花”），直接选该 spot；否则选覆盖度最高的 spot。
4. 明确说“第 5 页 / page 5”时直接按页码锁段，不再做全书模糊检索。
5. 中英检索词双向桥接：中文问“城堡”能找英文书，英文问 `castle / birthday card / dog` 也能找中文书。
6. 没有脚本命中时，才退回原来的加权检索；同分时优先当前页。
7. 跳转使用 **segment 中点**（`t0 + 0.5 * (t1 - t0)`），不再固定 `t0 + 0.35s` 落在淡入/淡出上。

### 1.4 帧/框定位兼容

- `spotNorm()` 同时兼容两种历史数据：
  - 归一化 `[x,y,w,h]`（0–1）；
  - 源页像素 `[x,y,w,h]`（用 `source_w/source_h` 归一化）。
- 旧时间轴没有 spots 时，`/api/film/<id>` 会用 `books/<id>/reader/book.json` 的页面 spots 补齐（包括封面），不必重新渲染影片。
- 读者页的 `renderRig` 只有在函数存在时才调用；缺实现时退回静态 `page.rig.image`，不会中断 spots 渲染。
- 静态资源缓存版本已从 `b2r-v1` 升到 `b2r-v2`，避免旧 JS 被 Service Worker 缓存。
- 封面时间轴现在也写入 `cover.spots`，封面上的城堡/人物可点。

## 2. 数据契约

读者页 `books/<id>/reader/book.json`：

```json
{
  "pages": [
    {
      "id": "p02",
      "art": "art/p02.jpg",
      "art_w": 1400,
      "art_h": 700,
      "spots": [
        {"name": "花花", "box": [0.11, 0.44, 0.11, 0.42], "desc": "..."}
      ]
    }
  ]
}
```

`box` 是 `[x, y, w, h]`，相对**当前 art 图**归一化。若使用源页像素，服务端/前端会用 `source_w/source_h` 归一化；不要混用两种坐标。

影片时间轴 `runs/<id>/reader_film/<run>/timeline.json`：

```json
{"segments": [{"id":"p02","source_page":2,"t0":3.0,"t1":14.0,
  "art_rect":[640,212,590,295],"spots":[...]}]}
```

## 3. 验证

```bash
node --check book2real/web/reader.js
node --check book2real/web/film.js
python tests/test_web.py      # 15 passed
python tests/test_film.py     # 9 passed
```

手工验证：

1. `python -m book2real reader --port 8899`
2. 打开 `http://127.0.0.1:8899/?book=cn01`，翻到第 2 页：应看到 3 个虚线框，右上角“可点元素 3”，点开有清单。
3. 打开 `http://127.0.0.1:8899/film?book=cn01`，拖到第 2 页：应看到 3 个带名称的框；点“可点元素 3”有清单。
4. 搜索“找到搭了九块积木的画面”应跳到第 3 页中点；“找到花花生日的画面”应跳到第 8 页并高亮“花花”。

## 4. 已知边界

- 没有 `spots` 的书（如 en02/en03）清单会显示 0；这需要先补策展/自动 spot，不能靠前端猜。
- bbox 是矩形遮罩，不是像素级分割；如果某个框本身标大了，前端只能按框显示。需要更精确的轮廓时，再给 spot 增加 `mask`/polygon 字段。
- 官方 50 条 query 脚本只在 `data/books/<id>/book.json` 存在时可用；`/api/film` 会自动读取，不回传音频路径。
