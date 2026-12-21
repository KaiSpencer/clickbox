SELECT toString(number % 500), ['api','db'][1 + number % 2],
       cityHash64(number) % 750,
       map('environment', if(number % 3 = 0, 'dev', 'prod'),
           'status', if(number % 7 = 0, 'error', 'ok'))
FROM numbers({offset:UInt64}, {size:UInt64})
