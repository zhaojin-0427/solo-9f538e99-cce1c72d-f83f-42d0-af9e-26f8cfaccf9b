# 定格动画补拍 · 叠图对位页

补拍时镜头挪动后，先用两张本地 PNG 对齐布景、再检查手偶姿势能否接上的单页工具。

- 选择**参考帧**和**试拍帧**两张本地 PNG；
- 在每张图上按**相同顺序**点两个布景点（先 1 后 2）；
- 用**平移 + 旋转 + 等比缩放**（两点相似变换）把试拍帧的两点对到参考帧上，半透明叠加；
- 换片期间旧叠图保留，透明度随时可调；只有当两张新图和各自的两个标记都有效时，才整对换上；
- 连换几对时只认最后一次选择；若最后一次有坏图或重合标记，会说明原因并保留上一次成功的叠图；
- 页面同时持有的全尺寸解码图**最多 3 张**（含待显示的）。

## 目录结构

```
stopmotion-overlay/
├── app/
│   ├── server.py              # Flask：页面 + PNG 校验接口（不落盘、不留存）
│   ├── templates/index.html   # 页面结构
│   └── static/
│       ├── overlay-core.js    # 无 DOM 核心：相似变换、标记校验、换片会话、解码预算
│       ├── app.js             # 浏览器接线：选片、标记、叠图换片生命周期
│       └── styles.css
├── tests/
│   ├── make_fixtures.py       # 纯标准库生成 PNG 夹具
│   ├── core.test.mjs          # 核心数学/预算/会话单测（node）
│   ├── app.integration.test.mjs # app.js 换片与交错换片集成测试（node + vm 模拟 DOM）
│   └── server_test.py         # Flask PNG 校验与接口测试
├── fixtures/                  # 生成的测试 PNG（ref/try/坏图/截断图）
├── Dockerfile
├── docker-compose.yml
├── requirements.txt
└── run-tests.sh
```

## 用 Docker Compose 启动

```bash
docker compose up --build
# 打开 http://localhost:8000
```

容器以只读根文件系统运行；上传的图片只在内存里校验，不写盘、不保存。

## 本地直接运行（不用 Docker）

```bash
python3 -m venv .venv
. .venv/bin/activate
pip install -r requirements.txt
gunicorn --bind 127.0.0.1:8000 app.server:app
# 或开发模式：flask --app app.server run --debug
```

## 自测

```bash
./run-tests.sh
```

会依次生成夹具、运行 Node 核心测试、Node 集成测试和 Python 后端测试。
只需要 Node 18+ 与 Python 3.11+（Flask 装进 venv）。

## 关键设计

### 两点相似变换
两点确定唯一的等比相似变换：缩放 = 参考两点距离 / 试拍两点距离，旋转 = 两点连线夹角差，
平移由“试拍第 1 点映射到参考第 1 点”解出。变换后两个标记点的理论残差为 0（页面显示数值残差）。

### 整对换上与“只认最后一次”
每次点击“整对换上”开始一个**换片代（generation）**。每个代在入口快照自己的文件与标记，
后续选片不会改写在途的代。解码走一条严格串行的“最新优先”锁：陈旧代拿到锁时立即放弃，
不解码、不占槽位；提交前还有多道陈旧复查。因此连换几对时，只有最后一代能提交。

### 坏图 / 重合标记
- 标记不全 → 不发请求，直接提示；
- 同图两点距离 < 1 像素（重合）→ 拒绝并说明是哪张图；
- 服务端 PNG 签名/IHDR/IEND 校验失败，或浏览器全尺寸解码失败 → 说明原因，**保留上次成功叠图**。

### 三张全尺寸解码图预算
`SlotRegistry` 硬性上限 3。全尺寸 `ImageBitmap` 只在“解码后→绘制到 canvas 前”短暂持有，
画完立即 `close()` 并释放槽位；屏幕上的像素由两张 canvas 的后备存储承载（属于绘制目标，不算解码图）。
预览与换片解码共用一把严格串行的最新优先锁，任何时刻最多一个临时解码；一次换片最多让两张新位图短暂共存，
故瞬时峰值为 2，稳态为 0，恒在 3 张上限以内（待显示的解码图也计入）。
