# 冷库门封热像复核（203 主任务）—— 一键构建并静态托管
# 多阶段：Node 22 构建 React + TypeScript + Vite，Nginx 托管 dist。
FROM node:22-alpine AS build
WORKDIR /app

# 先拷贝依赖清单，充分利用 Docker 层缓存。
COPY package.json package-lock.json ./
# 题目环境已配置 npmmirror；如需官方源可删除 --registry 参数。
RUN npm ci --no-audit --no-fund --registry=https://registry.npmmirror.com

# 拷贝源码与 public/data（两份 240×144 原始读数、操作序列 JSON）。
COPY . .
RUN npm run build

# 静态托管阶段。
FROM nginx:1.27-alpine
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 80
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=5 \
  CMD wget -q -O /dev/null http://127.0.0.1/ || exit 1
CMD ["nginx", "-g", "daemon off;"]
