FROM apify/actor-node:18
COPY . .
ENTRYPOINT ["node", "src/actor.js"]
