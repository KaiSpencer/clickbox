import errorRate from "./error-rate.sql";

const rates = await errorRate.run(client, { environment: "prod" });
const services = rates.map((rate) => rate.service);
