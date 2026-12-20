INSERT INTO spans (trace_id, service, duration_ms)
SELECT {traceId:String}, {service:LowCardinality(String)}, {durationMs:UInt32}
