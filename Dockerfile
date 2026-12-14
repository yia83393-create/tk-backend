FROM node:20-slim

ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    HEADLESS=1

WORKDIR /app

COPY package.json .
RUN npm install && npx playwright install --with-deps chromium

COPY server.js .

EXPOSE 8000

CMD ["node", "server.js"]
