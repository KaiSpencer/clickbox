import topConsumers from "./top-consumers.sql";

const consumers = await topConsumers.run(client, { accountId: 42n, limit: 3 });
const leaders = consumers.map((consumer) => consumer.consumer);
