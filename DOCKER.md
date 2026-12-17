# nav-panel Docker 部署

nav-panel 是单进程 Node.js 应用（Express + 内置 `node:sqlite`），镜像基于 `node:22-alpine`，没有原生编译依赖，x86_64 / ARM64 NAS 都可以直接构建。

**已有面板升级，先看第 5 节。** 不要用电脑上的旧 `data/` 覆盖 NAS 当前数据。需要保留原有 Docker 容器管理功能，按第 6 节同时启用 `compose.docker.yml`。

## 1. 前提

- Docker 24+ 与 Compose v2
- 一个可写目录放 `data/`（数据库与 favicon 缓存）
- 默认使用宿主机 `3000` 端口

## 2. 快速开始

在 `nav-panel` 目录（含 `Dockerfile`、`docker-compose.yml` 的那一层）执行：

```bash
docker compose up -d --build
docker compose ps
docker logs -f nav-panel
```

浏览器打开 `http://宿主机IP:3000`：

- 在可信网络中完成初始化。**只有空库可以注册管理员**，之后由管理员在「用户管理」中创建账号。已有账号无需重新注册
- 之后在「设置」里可以改站点名、主题、壁纸、搜索引擎等
- 数据落在 `./data/nav-panel.db`，图标缓存落在 `./data/favicons/`

停止 / 重启：

```bash
docker compose stop
docker compose start
docker compose restart
docker compose down          # 只删容器，./data 保留
```

## 3. 改端口

临时：

```bash
NAV_PANEL_PORT=8080 docker compose up -d
```

长期：在 `nav-panel` 目录新建 `.env`

```ini
NAV_PANEL_PORT=8080
```

再 `docker compose up -d`。容器内部始终监听 3000，只改宿主机映射。

## 4. 数据、备份与迁移

运行数据保存在 `./data`。若自定义了 `.env`、Compose 文件或反向代理配置，也请分别备份。数据备份示例：

```bash
docker compose stop
tar czf nav-panel-data-$(date +%Y%m%d-%H%M).tar.gz data/
docker compose start
```

迁移到另一台机器：复制整个 `nav-panel` 目录（至少 `data/`），重新 `docker compose up -d --build`。

> SQLite 在运行中备份可能拿到不一致状态，建议先 `stop`。不要在容器运行时直接复制 `nav-panel.db`。

## 5. 升级

`nav-panel-update.tar.gz` 是源码升级包，包含 `lib/`、`public/`、`assets/` 和构建配置，不含 `data/`、`.env`、`_backup/`、镜像和依赖。需要在 NAS 重新构建镜像。旧版 `nav-panel-image.tar.gz` 是回退用的原始镜像，不含这些改动。

将升级包放到原项目目录的**上一级**，进入原项目目录执行以下操作。先核实 `data/nav-panel.db` 存在，且挂载到此目录的确实是当前服务。以下按原始 `docker-compose.yml`、服务名 `nav-panel` 举例；如已手改配置，请先比较并合并变更，再启动。

```bash
set -e
test -s ./data/nav-panel.db
test -s ../nav-panel-update.tar.gz
umask 077
stamp=$(date +%Y%m%d-%H%M%S)
docker image tag "$(docker inspect -f '{{.Image}}' nav-panel)" "nav-panel:before-$stamp"
docker compose stop nav-panel
tar -czf "../nav-panel-before-$stamp.tar.gz" .
docker compose start nav-panel
tar -xzf ../nav-panel-update.tar.gz

# 普通导航（不挂载 Docker socket）
docker compose config -q
docker compose up -d --build nav-panel
docker compose ps
```

**保留容器管理时**，把最后三条命令换成第 6 节的命令。构建过程中旧容器可以继续提供服务，切换时会短暂重建。请在浏览器刷新后检查账号、卡片、便签。新版不会覆盖已有数据，仅按需添加索引。原目录和备份含有账号、会话和个人数据，请勿公开分享。

回退：将备份中的原代码和配置解包到单独目录确认，恢复原代码与配置（**不要覆盖正在使用的 `data/`**），用 `docker image tag nav-panel:before-时间戳 nav-panel:latest` 恢复镜像标签，再运行 `docker compose up -d --no-build --force-recreate nav-panel`。仅在确需回退数据时先停服，另存最新数据后再恢复旧库。

## 6. Docker 容器管理（可选）

默认配置不挂载 Docker socket。普通导航和系统状态不需要 Docker 权限。仅当需要在管理员的「系统状态」里管理容器时，在可信环境执行：

```bash
docker compose -f docker-compose.yml -f compose.docker.yml config -q
docker compose -f docker-compose.yml -f compose.docker.yml up -d --build nav-panel
docker compose -f docker-compose.yml -f compose.docker.yml ps
```

- **仅 Linux 宿主机**（群晖、威联通、Unraid、普通 Linux）可用
- 这个挂载等价于把宿主机 Docker 的 root 权限交给面板进程，只建议在可信内网使用
- 后续更新也请带上这两个 `-f` 参数。若 NAS 管理界面只支持一个配置文件，可将 `compose.docker.yml` 中的 socket 挂载行合并到主配置的 `volumes` 下
- 如果 Docker 守护进程不在默认路径，设置环境变量 `DOCKER_SOCKET=/容器内/socket路径`

容器内进程以 root 运行（为了访问 `docker.sock`），写入 `./data` 的文件属主也是 root；需要改属主时：

```bash
sudo chown -R 1000:1000 data/
```

## 7. 反向代理 / HTTPS

Caddy：

```caddyfile
panel.example.com {
    reverse_proxy 127.0.0.1:3000
}
```

Nginx：

```nginx
server {
    listen 443 ssl http2;
    server_name panel.example.com;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

注意：如果面板走 HTTPS，而卡片里填的是 `http://192.168.x.x` 的地址，浏览器会按混合内容拦截内嵌小窗口或图片；内网使用建议面板也走 HTTP，或反代时保持同协议。

## 8. 健康检查

镜像内置 `HEALTHCHECK`，访问 `/api/health` 确认 HTTP 服务和 SQLite 数据库可读：

```bash
docker ps                              # STATUS 列显示 (healthy)
docker inspect --format '{{.State.Health.Status}}' nav-panel
```

## 9. 常见问题

| 现象 | 处理 |
| --- | --- |
| `port is already allocated` | 改 `NAV_PANEL_PORT`，或停掉占用 3000 的进程 |
| `permission denied /var/run/docker.sock` | 确认宿主机是 Linux 且 socket 存在；容器需 root（默认）或匹配 socket 的组 |
| 启动报 `node:sqlite` 相关错误 | 基础镜像必须是 Node **22.5+**，不要改成更低版本 |
| 构建很慢/上下文很大 | 保留 `.dockerignore`，排除 `node_modules`、`data`、`_backup`、`.env` 和压缩包 |
| ARM NAS 构建失败 | 在设备上直接 `docker compose build`（基础镜像多架构）；交叉构建用 `docker buildx build --platform linux/arm64` |
| 离线环境 | `docker save nav-panel:latest \| gzip > nav-panel.tar.gz`，目标机 `docker load < nav-panel.tar.gz` |
| 抓不到图标 | 可使用本地上传或图标库；仅在愿意把公网域名发给第三方时启用 `FAVICON_PROVIDER=1` |

## 10. 安全提醒

- 不要在公网直接暴露 3000 端口；至少加 HTTPS 反代，或只在内网/VPN 使用
- `docker.sock` 挂载是最高权限入口；内网图标抓取也要求账号可信，不要给陌生人创建账号
- 全站使用 HTTPS 时在 `.env` 写入 `COOKIE_SECURE=1`，纯 HTTP 内网不要启用。会话使用 HttpOnly Cookie
- 自定义 JS 默认关闭，历史脚本保留不执行。确需执行自己可信的脚本时可用 `ALLOW_CUSTOM_JS=1`，仅限管理员。自定义 CSS 不受影响
- 默认启动时不会联网修复旧图标。需要一次性修复旧版损坏图标时可开启 `REPAIR_ICONS=1`，完成后改回 `0`。变更环境变量后需重新执行对应的 `up -d` 命令

## 11. 日常使用与测试

- 新便签自动以正文第一行非空文字命名（最多 30 个字符），列表预览从下一行开始。双击浮窗标题或点铅笔可以手动命名，重新勾选「跟随正文首行」即可恢复自动命名。旧版默认编号便签自动适配，已有自定义标题和日程名称保留。
- 顶栏「便签与日程」可搜索便签、打开独立浮窗。每个窗口顶部可拖动，右下角可缩放；图钉锁定位置和大小。布局按浏览器和账号保存，关闭浮窗不会删除内容或取消日程。
- 点浮窗「日程」，或在中心切换到「日程 → 新建日程」。每条便签对应一个日程；可按设备本地时间安排、提前提醒、静音、推迟 5 分钟或标记完成。日程随便签保存在数据库，升级自动新增可空的 `notes.schedule` 列，原便签不需要手动转换。
- 普通响 1 次；重要每 30 秒最多响 2 次；紧急每 10 秒最多响 3 次。可选清铃、琴音、短鸣或静音。点「试听」激活浏览器音频，音量按当前浏览器保存。关闭本次提醒只在本浏览器生效，完成和推迟会同步到其他设备。
- 提醒通过打开的导航页面触发，不是系统后台闹钟。标签页休眠或浏览器限制自动播放时可能延迟或无声；重新打开页面会显示尚未确认的到期提醒。
- 左侧选择分组，窄屏用左上角菜单打开分组与账号操作。桌面端可以上下拖动分组改顺序，也可以把卡片拖到侧栏换组。
- 点击分组标题折叠或展开，右侧「+」直接添加到该组。筛选时临时展开匹配结果，清空后恢复原来的折叠状态。
- 顶栏输入框筛选本地导航；时间旁的输入框用于网页搜索。卡片地址前的小地球或房屋表示正在改用外网或内网备用地址。
- `/` 聚焦筛选，支持分组名、标题、说明、地址，多词空格分隔；回车打开第一项，Esc 清空。清空筛选后才允许拖动排序
- 删除非空分组可以先移动卡片；只有明确选择一起删除时才会清除卡片。多台设备同时修改便签时，选择「另存副本」保留自己的修改和另一端的版本
- 推荐使用 Node.js 24 或项目 Docker 基础镜像。安装依赖后执行 `node --test` 或 `npm test`。测试使用独立临时数据库和模拟 Docker 服务。直接运行 `node server.js` 会读取本地 `data/`，调试时请将 `DATA_DIR` 指向新的临时目录，并设置 `HOST=127.0.0.1`
