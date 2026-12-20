import peakUsage from "./peak-usage.sql";

const peaks = await peakUsage.run(client, { limit: 5 });
const highest = peaks.map((peak) => peak.peak);
