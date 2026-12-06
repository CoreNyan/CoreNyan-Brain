# CoreNyan-Brain Ubuntu 容器镜像配方
# 注意：ChatHistoryStore.js 使用了 Node 原生 node:sqlite 模块，必须使用 Node 22.5+！
FROM docker.1ms.run/library/node:22-bookworm-slim

ENV TZ=Asia/Shanghai \
    DEBIAN_FRONTEND=noninteractive \
    NODE_ENV=production

# 安装 Git（用于 CloudSyncManager 异步备份记忆库）与中文字体基础支持
RUN sed -i 's/deb.debian.org/mirrors.aliyun.com/g' /etc/apt/sources.list.d/debian.sources && \
    apt-get update && apt-get install -y --no-install-recommends \
    git \
    ca-certificates \
    tzdata \
    && ln -snf /usr/share/zoneinfo/$TZ /etc/localtime && echo $TZ > /etc/timezone \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app/corenyan-brain

# 先拷贝 package.json 安装 Linux 原生依赖（自动拉取 linux-x64 版 sharp 二进制）
COPY package.json ./
RUN npm install --omit=dev --registry=https://registry.npmmirror.com

# 业务代码与记忆库建议通过 docker-compose volumes 挂载，也可直接 COPY 进镜像
COPY . .

CMD ["node", "app.js"]
