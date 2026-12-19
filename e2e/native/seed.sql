INSERT INTO hits VALUES (1,2,3,400,'foo','2013-07-14','X',1,4,'2013-07-14 11:20:00','https://google.test','Google',62,'https://www.site.test/a',42,0,9007199254740993,0,1,0,6,2868770270353813622,3594120000172545465,400,800),(2,2,0,200,'bar','2013-07-15','Y',0,0,'2013-07-15 11:21:00','https://example.org','Google',62,'https://site.test/b',17,0,9,0,0,0,-1,1,2,200,600);

INSERT INTO traces VALUES ('2024-01-01 12:00:00.123456789','abc','GET','web',{'host':'api'},42);

INSERT INTO events (id,name,ts,amount,tags,props,pair,opt) VALUES (1,'abc','2024-01-01 00:00:00.123456789',1.20,['x','y'],map('x',1,'x',NULL),(1,NULL),NULL),(9007199254740993,'def','2024-01-02 00:00:00.000000001',-2.35,[],map(),(2,'ok'),'z');

INSERT INTO misc (ip,ip6,token,huge,state,nums,pt,nest.k,nest.n) VALUES ('127.0.0.1','::1','abcd',123,'ok','one',(1,2),['x','y'],[1,9007199254740993]);

INSERT INTO activity VALUES (1,1,'2024-01-01','view'),(1,1,'2024-01-08','cart');

INSERT INTO usage_events VALUES (1,'foo','2024-01-01',2,1.2000,true);

INSERT INTO spans VALUES ('a','web',100,{'environment':'prod','status':'error'});

INSERT INTO otel_logs SELECT now(), 'info','http','clickhouse-exporter',map('container_name','/example_flog_1');

INSERT INTO arrays_test VALUES ('Hello',[1,2]),('empty',[]);

INSERT INTO stock VALUES (10,2,1),(20,1,2);

INSERT INTO sessions_raw VALUES (1,'a','u1','2024-02-01 11:00:00','2024-02-01 11:00:13',['/','/checkout']),(1,'b','u2','2024-02-01 12:00:00','2024-02-01 12:01:00',[]),(2,'a','u1','2024-02-02 00:00:00','2024-02-02 00:00:01',['/other']);

INSERT INTO people VALUES (1,'u1',1,0,'{"email":"old"}'),(1,'u1',2,0,'{"email":"one@example.test"}'),(1,'u2',1,1,'{}'),(2,'u1',1,0,'{"email":"other"}');

INSERT INTO observations VALUES ('demo','t1','a',1,'small',1.1,{'input':1},'2024-01-01 11:00:00',NULL),('demo','t1','a',2,'small',0.123456,{'input':42,'output':5},'2024-01-01 11:00:00','2024-01-01 11:00:01.234'),('demo','t1','b',1,'large',0.001,{},'2024-01-02 10:00:00',NULL),('other','t1','a',1,'other',100,{},'2024-01-02 11:00:00',NULL)
