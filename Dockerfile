# nav-panel Docker 镜像
# 运行前提：Node.js >= 22.5（依赖内置 node:sqlite，无需原生编译）
FROM node:22-alpine

# Alpine 默认不带时区库，补上后 TZ=Asia/Shanghai 才真正生效
RUN apk add --no-cache tzdata
ENV TZ=Asia/Shanghai

WORKDIR /app
ENV NODE_ENV=production

# 先装依赖（利用构建缓存）；有 lockfile 时用 npm ci 保证可复现
ARG NPM_REGISTRY=https://registry.npmmirror.com
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --registry="$NPM_REGISTRY" && npm cache clean --force

# 再拷贝代码
COPY db.js server.js ./
COPY lib ./lib
COPY public ./public
COPY assets ./assets

# 数据持久化目录（数据库 + favicon 缓存）
RUN mkdir -p /app/data
VOLUME ["/app/data"]

EXPOSE 3000
# 同时确认 HTTP 路由和数据库可读
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health',{signal:AbortSignal.timeout(3000)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
