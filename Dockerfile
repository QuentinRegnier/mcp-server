FROM node:22-slim

RUN apt-get update && apt-get install -y nginx && rm -rf /var/lib/apt/lists/*
RUN npm install -g supergateway @openbnb/mcp-server-airbnb google-flights-mcp

COPY nginx.conf /etc/nginx/sites-available/default

EXPOSE 10000

CMD ["sh", "-c", "supergateway --stdio 'npx -y @openbnb/mcp-server-airbnb --ignore-robots-txt' --port 8001 --outputTransport streamableHttp & supergateway --stdio 'npx -y google-flights-mcp' --port 8002 --outputTransport streamableHttp & nginx -g 'daemon off;'"]
