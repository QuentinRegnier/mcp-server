FROM node:22-slim

RUN npm install -g supergateway @openbnb/mcp-server-airbnb

# Installation d'un proxy léger pour exposer Airbnb et les vols sur un seul port
RUN apt-get update && apt-get install -y nginx && rm -rf /var/lib/apt/lists/*
COPY nginx.conf /etc/nginx/sites-available/default

EXPOSE 8080

CMD ["sh", "-c", "supergateway --stdio 'npx -y @openbnb/mcp-server-airbnb' --port 8001 --outputTransport streamableHttp & supergateway --stdio 'npx -y mcp-server-flights' --port 8002 --outputTransport streamableHttp & nginx -g 'daemon off;'"]
