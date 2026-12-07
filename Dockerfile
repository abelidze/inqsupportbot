FROM node:24.12.0

ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
ENV RUSTPLUS_BROWSER_SANDBOX=false
RUN PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npx --yes playwright-chromium@1.65.2 install --with-deps chromium

RUN mkdir -p /chat
WORKDIR /chat
COPY . .

EXPOSE 9090

CMD [ "yarn", "start" ]
