FROM oven/bun:1.5.0@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8

WORKDIR /app

COPY package.json tsconfig.json ./
COPY src ./src
COPY bin ./bin

ENV PORT=10661

EXPOSE 10661

CMD ["bun", "src/main.ts"]
