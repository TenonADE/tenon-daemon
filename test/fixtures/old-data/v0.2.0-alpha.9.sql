-- daemon a7589372fa3379598744e26c9d8bd452d19cd28c
PRAGMA user_version=4;
PRAGMA foreign_keys=OFF;
BEGIN TRANSACTION;
CREATE TABLE scratch_projects (id TEXT PRIMARY KEY, payload TEXT NOT NULL) STRICT;
INSERT INTO scratch_projects VALUES('scratch:a86bfa32-381c-40ee-9e5c-a1ccebb5882c','{"type":"Project","id":"scratch:a86bfa32-381c-40ee-9e5c-a1ccebb5882c","deviceId":"c0af299d-3d02-4600-8af5-53eb0aa8dc89","kind":"scratch","path":"/sample/agents/a86bfa32-381c-40ee-9e5c-a1ccebb5882c","name":"No project"}');
CREATE TABLE sessions (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, payload TEXT NOT NULL
  ) STRICT;
INSERT INTO sessions VALUES('a86bfa32-381c-40ee-9e5c-a1ccebb5882c','scratch:a86bfa32-381c-40ee-9e5c-a1ccebb5882c','{"type":"Session","id":"a86bfa32-381c-40ee-9e5c-a1ccebb5882c","projectId":"scratch:a86bfa32-381c-40ee-9e5c-a1ccebb5882c","runtimeId":"c0af299d-3d02-4600-8af5-53eb0aa8dc89:fake:test","title":"图书馆","titleSource":"user","kind":"main","readOnly":false,"canDelegate":true,"unattended":false,"plugins":[{"pluginId":"boss","projectIds":["work"]}],"config":{},"workspace":{"path":"/sample/agents/a86bfa32-381c-40ee-9e5c-a1ccebb5882c"},"createdAt":1798262325044,"updatedAt":1798262325044}');
INSERT INTO sessions VALUES('b53cdc77-8201-4747-bc22-af29b8b12688','scratch:a86bfa32-381c-40ee-9e5c-a1ccebb5882c','{"type":"Session","id":"b53cdc77-8201-4747-bc22-af29b8b12688","projectId":"scratch:a86bfa32-381c-40ee-9e5c-a1ccebb5882c","runtimeId":"c0af299d-3d02-4600-8af5-53eb0aa8dc89:fake:test","title":"讨论借阅期限","titleSource":"prompt","kind":"main","readOnly":false,"canDelegate":false,"unattended":false,"plugins":[],"topicOf":"a86bfa32-381c-40ee-9e5c-a1ccebb5882c","config":{},"workspace":{"path":"/sample/agents/a86bfa32-381c-40ee-9e5c-a1ccebb5882c"},"createdAt":1798262325049,"updatedAt":1798262325062.0}');
INSERT INTO sessions VALUES('89837473-bc88-4cfd-a150-b6ffba70bc88','work','{"type":"Session","id":"89837473-bc88-4cfd-a150-b6ffba70bc88","projectId":"work","runtimeId":"c0af299d-3d02-4600-8af5-53eb0aa8dc89:fake:test","title":"整理借阅记录","titleSource":"prompt","kind":"main","readOnly":false,"canDelegate":true,"unattended":false,"config":{},"workspace":{"path":"/sample","branch":"sample","worktree":false},"createdAt":1798262325065,"updatedAt":1798262325074.0}');
INSERT INTO sessions VALUES('36d56bed-1d62-4347-ab8b-73c614de8999','work','{"type":"Session","id":"36d56bed-1d62-4347-ab8b-73c614de8999","projectId":"work","runtimeId":"c0af299d-3d02-4600-8af5-53eb0aa8dc89:fake:test","title":"核对借阅编号","titleSource":"delegation","kind":"main","readOnly":false,"canDelegate":false,"unattended":false,"delegatedFrom":{"sessionId":"89837473-bc88-4cfd-a150-b6ffba70bc88","delegationId":"books"},"config":{"permissionMode":"auto"},"workspace":{"path":"/sample","branch":"sample","worktree":false},"createdAt":1798262325087,"updatedAt":1798262325091.0}');
INSERT INTO sessions VALUES('22229ea9-f5b9-4d52-9337-d8402745f83a','work','{"type":"Session","id":"22229ea9-f5b9-4d52-9337-d8402745f83a","projectId":"work","runtimeId":"c0af299d-3d02-4600-8af5-53eb0aa8dc89:fake:test","title":"approve","titleSource":"prompt","kind":"main","readOnly":false,"canDelegate":true,"unattended":false,"config":{},"workspace":{"path":"/sample","branch":"sample","worktree":false},"createdAt":1798262325095,"updatedAt":1798262325097.0}');
CREATE TABLE runs (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id),
    payload TEXT NOT NULL, status TEXT
  ) STRICT;
INSERT INTO runs VALUES('328aae39-e3ec-4386-acde-7e9cffc32eb2','a86bfa32-381c-40ee-9e5c-a1ccebb5882c','{"type":"Run","id":"328aae39-e3ec-4386-acde-7e9cffc32eb2","sessionId":"a86bfa32-381c-40ee-9e5c-a1ccebb5882c","runtimeId":"c0af299d-3d02-4600-8af5-53eb0aa8dc89:fake:test","nativeSessionId":"216034b3-25b1-43ba-8180-02edcd028296","status":"running"}',NULL);
INSERT INTO runs VALUES('4ceb1077-4f3d-456b-b7ee-b2dc2eb7fe9a','b53cdc77-8201-4747-bc22-af29b8b12688','{"type":"Run","id":"4ceb1077-4f3d-456b-b7ee-b2dc2eb7fe9a","sessionId":"b53cdc77-8201-4747-bc22-af29b8b12688","runtimeId":"c0af299d-3d02-4600-8af5-53eb0aa8dc89:fake:test","nativeSessionId":"b105eb95-56cb-4132-a1ea-b87a06b4f0ae","status":"running"}',NULL);
INSERT INTO runs VALUES('bde1c64a-6efb-49f0-a256-f2b0c2d1db6f','89837473-bc88-4cfd-a150-b6ffba70bc88','{"type":"Run","id":"bde1c64a-6efb-49f0-a256-f2b0c2d1db6f","sessionId":"89837473-bc88-4cfd-a150-b6ffba70bc88","runtimeId":"c0af299d-3d02-4600-8af5-53eb0aa8dc89:fake:test","nativeSessionId":"8ec31e2e-7b1c-40ab-acc6-4c963c44f64d","status":"running"}',NULL);
INSERT INTO runs VALUES('aa9ff977-26a1-488f-a0c3-23b67b03524e','36d56bed-1d62-4347-ab8b-73c614de8999','{"type":"Run","id":"aa9ff977-26a1-488f-a0c3-23b67b03524e","sessionId":"36d56bed-1d62-4347-ab8b-73c614de8999","runtimeId":"c0af299d-3d02-4600-8af5-53eb0aa8dc89:fake:test","nativeSessionId":"2ac2dd78-27db-4f4f-b538-b44bf19e1b33","status":"running"}',NULL);
INSERT INTO runs VALUES('23f7120a-ee47-4394-be38-b7999e03de70','22229ea9-f5b9-4d52-9337-d8402745f83a','{"type":"Run","id":"23f7120a-ee47-4394-be38-b7999e03de70","sessionId":"22229ea9-f5b9-4d52-9337-d8402745f83a","runtimeId":"c0af299d-3d02-4600-8af5-53eb0aa8dc89:fake:test","nativeSessionId":"73deaa5a-f4e1-4a8f-933e-35c975559c71","status":"running"}',NULL);
CREATE TABLE turns (
    id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id),
    payload TEXT NOT NULL, status TEXT
  ) STRICT;
INSERT INTO turns VALUES('9b817580-685b-4428-8895-349264bb2f24','4ceb1077-4f3d-456b-b7ee-b2dc2eb7fe9a','{"type":"Turn","id":"9b817580-685b-4428-8895-349264bb2f24","runId":"4ceb1077-4f3d-456b-b7ee-b2dc2eb7fe9a","text":"讨论借阅期限","config":{},"status":"completed","startedAt":1798262325051,"endedAt":1798262325062}','completed');
INSERT INTO turns VALUES('67fa5835-8e38-4a9a-b519-1102fc118022','bde1c64a-6efb-49f0-a256-f2b0c2d1db6f','{"type":"Turn","id":"67fa5835-8e38-4a9a-b519-1102fc118022","runId":"bde1c64a-6efb-49f0-a256-f2b0c2d1db6f","text":"整理借阅记录","config":{},"status":"completed","startedAt":1798262325071,"endedAt":1798262325074}','completed');
INSERT INTO turns VALUES('d15fc513-e270-4733-ba73-ad2fcdb3e1df','aa9ff977-26a1-488f-a0c3-23b67b03524e','{"type":"Turn","id":"d15fc513-e270-4733-ba73-ad2fcdb3e1df","runId":"aa9ff977-26a1-488f-a0c3-23b67b03524e","text":"核对借阅编号","config":{"permissionMode":"auto"},"status":"completed","startedAt":1798262325087,"endedAt":1798262325091}','completed');
INSERT INTO turns VALUES('3903e3fa-d4ff-47e6-b30e-7f84ce741534','23f7120a-ee47-4394-be38-b7999e03de70','{"type":"Turn","id":"3903e3fa-d4ff-47e6-b30e-7f84ce741534","runId":"23f7120a-ee47-4394-be38-b7999e03de70","text":"approve","config":{},"status":"running","startedAt":1798262325097}',NULL);
CREATE TABLE events (
    session_id TEXT NOT NULL REFERENCES sessions(id), seq INTEGER NOT NULL CHECK(seq > 0),
    payload TEXT NOT NULL, PRIMARY KEY (session_id, seq)
  ) STRICT;
INSERT INTO events VALUES('a86bfa32-381c-40ee-9e5c-a1ccebb5882c',1,'{"type":"SessionCreated","sessionId":"a86bfa32-381c-40ee-9e5c-a1ccebb5882c","seq":1,"session":{"type":"Session","id":"a86bfa32-381c-40ee-9e5c-a1ccebb5882c","projectId":"scratch:a86bfa32-381c-40ee-9e5c-a1ccebb5882c","runtimeId":"c0af299d-3d02-4600-8af5-53eb0aa8dc89:fake:test","title":"图书馆","titleSource":"user","kind":"main","readOnly":false,"canDelegate":true,"unattended":false,"plugins":[{"pluginId":"boss","projectIds":["work"]}],"config":{},"workspace":{"path":"/sample/agents/a86bfa32-381c-40ee-9e5c-a1ccebb5882c"},"createdAt":1798262325044,"updatedAt":1798262325044}}');
INSERT INTO events VALUES('a86bfa32-381c-40ee-9e5c-a1ccebb5882c',2,'{"type":"RunStarted","sessionId":"a86bfa32-381c-40ee-9e5c-a1ccebb5882c","seq":2,"run":{"type":"Run","id":"328aae39-e3ec-4386-acde-7e9cffc32eb2","sessionId":"a86bfa32-381c-40ee-9e5c-a1ccebb5882c","runtimeId":"c0af299d-3d02-4600-8af5-53eb0aa8dc89:fake:test","nativeSessionId":"216034b3-25b1-43ba-8180-02edcd028296","status":"running"}}');
INSERT INTO events VALUES('b53cdc77-8201-4747-bc22-af29b8b12688',1,'{"type":"SessionCreated","sessionId":"b53cdc77-8201-4747-bc22-af29b8b12688","seq":1,"session":{"type":"Session","id":"b53cdc77-8201-4747-bc22-af29b8b12688","projectId":"scratch:a86bfa32-381c-40ee-9e5c-a1ccebb5882c","runtimeId":"c0af299d-3d02-4600-8af5-53eb0aa8dc89:fake:test","kind":"main","readOnly":false,"canDelegate":false,"unattended":false,"plugins":[],"topicOf":"a86bfa32-381c-40ee-9e5c-a1ccebb5882c","config":{},"workspace":{"path":"/sample/agents/a86bfa32-381c-40ee-9e5c-a1ccebb5882c"},"createdAt":1798262325049,"updatedAt":1798262325049}}');
INSERT INTO events VALUES('b53cdc77-8201-4747-bc22-af29b8b12688',2,'{"type":"RunStarted","sessionId":"b53cdc77-8201-4747-bc22-af29b8b12688","seq":2,"run":{"type":"Run","id":"4ceb1077-4f3d-456b-b7ee-b2dc2eb7fe9a","sessionId":"b53cdc77-8201-4747-bc22-af29b8b12688","runtimeId":"c0af299d-3d02-4600-8af5-53eb0aa8dc89:fake:test","nativeSessionId":"b105eb95-56cb-4132-a1ea-b87a06b4f0ae","status":"running"}}');
INSERT INTO events VALUES('b53cdc77-8201-4747-bc22-af29b8b12688',3,'{"type":"SessionUpdated","sessionId":"b53cdc77-8201-4747-bc22-af29b8b12688","seq":3,"session":{"type":"Session","id":"b53cdc77-8201-4747-bc22-af29b8b12688","projectId":"scratch:a86bfa32-381c-40ee-9e5c-a1ccebb5882c","runtimeId":"c0af299d-3d02-4600-8af5-53eb0aa8dc89:fake:test","title":"讨论借阅期限","titleSource":"prompt","kind":"main","readOnly":false,"canDelegate":false,"unattended":false,"plugins":[],"topicOf":"a86bfa32-381c-40ee-9e5c-a1ccebb5882c","config":{},"workspace":{"path":"/sample/agents/a86bfa32-381c-40ee-9e5c-a1ccebb5882c"},"createdAt":1798262325049,"updatedAt":1798262325049}}');
INSERT INTO events VALUES('b53cdc77-8201-4747-bc22-af29b8b12688',4,'{"type":"TurnStarted","sessionId":"b53cdc77-8201-4747-bc22-af29b8b12688","seq":4,"turn":{"type":"Turn","id":"9b817580-685b-4428-8895-349264bb2f24","runId":"4ceb1077-4f3d-456b-b7ee-b2dc2eb7fe9a","text":"讨论借阅期限","config":{},"status":"running","startedAt":1798262325051}}');
INSERT INTO events VALUES('b53cdc77-8201-4747-bc22-af29b8b12688',5,'{"type":"ItemAdded","sessionId":"b53cdc77-8201-4747-bc22-af29b8b12688","seq":5,"item":{"type":"userMessage","id":"45490d4f-4d88-405e-b180-d8b0ab136bcb","turnId":"9b817580-685b-4428-8895-349264bb2f24","startedAt":1798262325052,"status":"completed","text":"讨论借阅期限"}}');
INSERT INTO events VALUES('b53cdc77-8201-4747-bc22-af29b8b12688',6,'{"type":"ItemAdded","sessionId":"b53cdc77-8201-4747-bc22-af29b8b12688","seq":6,"item":{"type":"agentMessage","id":"9b817580-685b-4428-8895-349264bb2f24:b612a28c-323c-47c4-82b3-02f6d5b257d8","turnId":"9b817580-685b-4428-8895-349264bb2f24","startedAt":1798262325059,"status":"running","text":""}}');
INSERT INTO events VALUES('b53cdc77-8201-4747-bc22-af29b8b12688',7,'{"type":"ItemDelta","sessionId":"b53cdc77-8201-4747-bc22-af29b8b12688","seq":7,"itemId":"9b817580-685b-4428-8895-349264bb2f24:b612a28c-323c-47c4-82b3-02f6d5b257d8","field":"text","delta":"讨论借阅期限"}');
INSERT INTO events VALUES('b53cdc77-8201-4747-bc22-af29b8b12688',8,'{"type":"ItemUpdated","sessionId":"b53cdc77-8201-4747-bc22-af29b8b12688","seq":8,"item":{"type":"agentMessage","id":"9b817580-685b-4428-8895-349264bb2f24:b612a28c-323c-47c4-82b3-02f6d5b257d8","turnId":"9b817580-685b-4428-8895-349264bb2f24","startedAt":1798262325059,"endedAt":1798262325060,"status":"completed","text":"讨论借阅期限"}}');
INSERT INTO events VALUES('b53cdc77-8201-4747-bc22-af29b8b12688',9,'{"type":"UsageUpdated","sessionId":"b53cdc77-8201-4747-bc22-af29b8b12688","seq":9,"runId":"4ceb1077-4f3d-456b-b7ee-b2dc2eb7fe9a","inputTokens":3,"outputTokens":7}');
INSERT INTO events VALUES('b53cdc77-8201-4747-bc22-af29b8b12688',10,'{"type":"TurnEnded","sessionId":"b53cdc77-8201-4747-bc22-af29b8b12688","seq":10,"turnId":"9b817580-685b-4428-8895-349264bb2f24","status":"completed","endedAt":1798262325062}');
INSERT INTO events VALUES('89837473-bc88-4cfd-a150-b6ffba70bc88',1,'{"type":"SessionCreated","sessionId":"89837473-bc88-4cfd-a150-b6ffba70bc88","seq":1,"session":{"type":"Session","id":"89837473-bc88-4cfd-a150-b6ffba70bc88","projectId":"work","runtimeId":"c0af299d-3d02-4600-8af5-53eb0aa8dc89:fake:test","kind":"main","readOnly":false,"canDelegate":true,"unattended":false,"config":{},"workspace":{"path":"/sample","branch":"sample","worktree":false},"createdAt":1798262325065,"updatedAt":1798262325065}}');
INSERT INTO events VALUES('89837473-bc88-4cfd-a150-b6ffba70bc88',2,'{"type":"RunStarted","sessionId":"89837473-bc88-4cfd-a150-b6ffba70bc88","seq":2,"run":{"type":"Run","id":"bde1c64a-6efb-49f0-a256-f2b0c2d1db6f","sessionId":"89837473-bc88-4cfd-a150-b6ffba70bc88","runtimeId":"c0af299d-3d02-4600-8af5-53eb0aa8dc89:fake:test","nativeSessionId":"8ec31e2e-7b1c-40ab-acc6-4c963c44f64d","status":"running"}}');
INSERT INTO events VALUES('89837473-bc88-4cfd-a150-b6ffba70bc88',3,'{"type":"SessionUpdated","sessionId":"89837473-bc88-4cfd-a150-b6ffba70bc88","seq":3,"session":{"type":"Session","id":"89837473-bc88-4cfd-a150-b6ffba70bc88","projectId":"work","runtimeId":"c0af299d-3d02-4600-8af5-53eb0aa8dc89:fake:test","title":"整理借阅记录","titleSource":"prompt","kind":"main","readOnly":false,"canDelegate":true,"unattended":false,"config":{},"workspace":{"path":"/sample","branch":"sample","worktree":false},"createdAt":1798262325065,"updatedAt":1798262325065}}');
INSERT INTO events VALUES('89837473-bc88-4cfd-a150-b6ffba70bc88',4,'{"type":"TurnStarted","sessionId":"89837473-bc88-4cfd-a150-b6ffba70bc88","seq":4,"turn":{"type":"Turn","id":"67fa5835-8e38-4a9a-b519-1102fc118022","runId":"bde1c64a-6efb-49f0-a256-f2b0c2d1db6f","text":"整理借阅记录","config":{},"status":"running","startedAt":1798262325071}}');
INSERT INTO events VALUES('89837473-bc88-4cfd-a150-b6ffba70bc88',5,'{"type":"ItemAdded","sessionId":"89837473-bc88-4cfd-a150-b6ffba70bc88","seq":5,"item":{"type":"userMessage","id":"fc7b2291-b7e0-4582-b485-35b66a16acea","turnId":"67fa5835-8e38-4a9a-b519-1102fc118022","startedAt":1798262325071,"status":"completed","attachments":[{"id":"f8935063-d108-4871-a236-d4b23dfbe153","name":"list.txt","mimeType":"text/plain","size":4}],"text":"整理借阅记录"}}');
INSERT INTO events VALUES('89837473-bc88-4cfd-a150-b6ffba70bc88',6,'{"type":"ItemAdded","sessionId":"89837473-bc88-4cfd-a150-b6ffba70bc88","seq":6,"item":{"type":"agentMessage","id":"67fa5835-8e38-4a9a-b519-1102fc118022:95739090-d6d3-4e12-b512-e13f191dc2b3","turnId":"67fa5835-8e38-4a9a-b519-1102fc118022","startedAt":1798262325073,"status":"running","text":""}}');
INSERT INTO events VALUES('89837473-bc88-4cfd-a150-b6ffba70bc88',7,'{"type":"ItemDelta","sessionId":"89837473-bc88-4cfd-a150-b6ffba70bc88","seq":7,"itemId":"67fa5835-8e38-4a9a-b519-1102fc118022:95739090-d6d3-4e12-b512-e13f191dc2b3","field":"text","delta":"整理借阅记录\n\n[Attached: list.txt, saved at /sample/data/attachments/f8935063-d108-4871-a236-d4b23dfbe153/list.txt]"}');
INSERT INTO events VALUES('89837473-bc88-4cfd-a150-b6ffba70bc88',8,'{"type":"ItemUpdated","sessionId":"89837473-bc88-4cfd-a150-b6ffba70bc88","seq":8,"item":{"type":"agentMessage","id":"67fa5835-8e38-4a9a-b519-1102fc118022:95739090-d6d3-4e12-b512-e13f191dc2b3","turnId":"67fa5835-8e38-4a9a-b519-1102fc118022","startedAt":1798262325073,"endedAt":1798262325074,"status":"completed","text":"整理借阅记录\n\n[Attached: list.txt, saved at /sample/data/attachments/f8935063-d108-4871-a236-d4b23dfbe153/list.txt]"}}');
INSERT INTO events VALUES('89837473-bc88-4cfd-a150-b6ffba70bc88',9,'{"type":"UsageUpdated","sessionId":"89837473-bc88-4cfd-a150-b6ffba70bc88","seq":9,"runId":"bde1c64a-6efb-49f0-a256-f2b0c2d1db6f","inputTokens":3,"outputTokens":7}');
INSERT INTO events VALUES('89837473-bc88-4cfd-a150-b6ffba70bc88',10,'{"type":"TurnEnded","sessionId":"89837473-bc88-4cfd-a150-b6ffba70bc88","seq":10,"turnId":"67fa5835-8e38-4a9a-b519-1102fc118022","status":"completed","endedAt":1798262325074}');
INSERT INTO events VALUES('89837473-bc88-4cfd-a150-b6ffba70bc88',11,'{"type":"ItemAdded","sessionId":"89837473-bc88-4cfd-a150-b6ffba70bc88","seq":11,"item":{"type":"delegation","id":"01bc9044-ab22-4ac1-8ea4-63852fdcd784","startedAt":1798262325085,"status":"pending","delegation":{"type":"Delegation","id":"books","rootSessionId":"89837473-bc88-4cfd-a150-b6ffba70bc88","parentSessionId":"89837473-bc88-4cfd-a150-b6ffba70bc88","depth":1,"canDelegate":false,"deviceId":"c0af299d-3d02-4600-8af5-53eb0aa8dc89","runtimeId":"c0af299d-3d02-4600-8af5-53eb0aa8dc89:fake:test","projectId":"work","state":"queued","permissionMode":"auto","revision":0},"task":"核对借阅编号","notification":"none"}}');
INSERT INTO events VALUES('36d56bed-1d62-4347-ab8b-73c614de8999',1,'{"type":"SessionCreated","sessionId":"36d56bed-1d62-4347-ab8b-73c614de8999","seq":1,"session":{"type":"Session","id":"36d56bed-1d62-4347-ab8b-73c614de8999","projectId":"work","runtimeId":"c0af299d-3d02-4600-8af5-53eb0aa8dc89:fake:test","title":"核对借阅编号","titleSource":"delegation","kind":"main","readOnly":false,"canDelegate":false,"unattended":false,"delegatedFrom":{"sessionId":"89837473-bc88-4cfd-a150-b6ffba70bc88","delegationId":"books"},"config":{"permissionMode":"auto"},"workspace":{"path":"/sample","branch":"sample","worktree":false},"createdAt":1798262325087,"updatedAt":1798262325087}}');
INSERT INTO events VALUES('36d56bed-1d62-4347-ab8b-73c614de8999',2,'{"type":"RunStarted","sessionId":"36d56bed-1d62-4347-ab8b-73c614de8999","seq":2,"run":{"type":"Run","id":"aa9ff977-26a1-488f-a0c3-23b67b03524e","sessionId":"36d56bed-1d62-4347-ab8b-73c614de8999","runtimeId":"c0af299d-3d02-4600-8af5-53eb0aa8dc89:fake:test","nativeSessionId":"2ac2dd78-27db-4f4f-b538-b44bf19e1b33","status":"running"}}');
INSERT INTO events VALUES('36d56bed-1d62-4347-ab8b-73c614de8999',3,'{"type":"TurnStarted","sessionId":"36d56bed-1d62-4347-ab8b-73c614de8999","seq":3,"turn":{"type":"Turn","id":"d15fc513-e270-4733-ba73-ad2fcdb3e1df","runId":"aa9ff977-26a1-488f-a0c3-23b67b03524e","text":"核对借阅编号","config":{"permissionMode":"auto"},"status":"running","startedAt":1798262325087}}');
INSERT INTO events VALUES('36d56bed-1d62-4347-ab8b-73c614de8999',4,'{"type":"ItemAdded","sessionId":"36d56bed-1d62-4347-ab8b-73c614de8999","seq":4,"item":{"type":"userMessage","id":"d3b7dc08-d59f-48c0-8191-755386e1de63","turnId":"d15fc513-e270-4733-ba73-ad2fcdb3e1df","startedAt":1798262325087,"status":"completed","text":"核对借阅编号"}}');
INSERT INTO events VALUES('89837473-bc88-4cfd-a150-b6ffba70bc88',12,'{"type":"ItemUpdated","sessionId":"89837473-bc88-4cfd-a150-b6ffba70bc88","seq":12,"item":{"type":"delegation","id":"01bc9044-ab22-4ac1-8ea4-63852fdcd784","startedAt":1798262325085,"status":"pending","delegation":{"type":"Delegation","id":"books","rootSessionId":"89837473-bc88-4cfd-a150-b6ffba70bc88","parentSessionId":"89837473-bc88-4cfd-a150-b6ffba70bc88","childSessionId":"36d56bed-1d62-4347-ab8b-73c614de8999","depth":1,"canDelegate":false,"deviceId":"c0af299d-3d02-4600-8af5-53eb0aa8dc89","runtimeId":"c0af299d-3d02-4600-8af5-53eb0aa8dc89:fake:test","projectId":"work","state":"accepted","permissionMode":"auto","revision":0},"task":"核对借阅编号","notification":"none"}}');
INSERT INTO events VALUES('89837473-bc88-4cfd-a150-b6ffba70bc88',13,'{"type":"ItemUpdated","sessionId":"89837473-bc88-4cfd-a150-b6ffba70bc88","seq":13,"item":{"type":"delegation","id":"01bc9044-ab22-4ac1-8ea4-63852fdcd784","startedAt":1798262325085,"status":"running","delegation":{"type":"Delegation","id":"books","rootSessionId":"89837473-bc88-4cfd-a150-b6ffba70bc88","parentSessionId":"89837473-bc88-4cfd-a150-b6ffba70bc88","childSessionId":"36d56bed-1d62-4347-ab8b-73c614de8999","depth":1,"canDelegate":false,"deviceId":"c0af299d-3d02-4600-8af5-53eb0aa8dc89","runtimeId":"c0af299d-3d02-4600-8af5-53eb0aa8dc89:fake:test","projectId":"work","state":"running","permissionMode":"auto","revision":0},"task":"核对借阅编号","notification":"none"}}');
INSERT INTO events VALUES('36d56bed-1d62-4347-ab8b-73c614de8999',5,'{"type":"ItemAdded","sessionId":"36d56bed-1d62-4347-ab8b-73c614de8999","seq":5,"item":{"type":"agentMessage","id":"d15fc513-e270-4733-ba73-ad2fcdb3e1df:f196e281-befa-4f29-a64a-9f8c0d2d3d69","turnId":"d15fc513-e270-4733-ba73-ad2fcdb3e1df","startedAt":1798262325091,"status":"running","text":""}}');
INSERT INTO events VALUES('36d56bed-1d62-4347-ab8b-73c614de8999',6,'{"type":"ItemDelta","sessionId":"36d56bed-1d62-4347-ab8b-73c614de8999","seq":6,"itemId":"d15fc513-e270-4733-ba73-ad2fcdb3e1df:f196e281-befa-4f29-a64a-9f8c0d2d3d69","field":"text","delta":"核对借阅编号"}');
INSERT INTO events VALUES('36d56bed-1d62-4347-ab8b-73c614de8999',7,'{"type":"ItemUpdated","sessionId":"36d56bed-1d62-4347-ab8b-73c614de8999","seq":7,"item":{"type":"agentMessage","id":"d15fc513-e270-4733-ba73-ad2fcdb3e1df:f196e281-befa-4f29-a64a-9f8c0d2d3d69","turnId":"d15fc513-e270-4733-ba73-ad2fcdb3e1df","startedAt":1798262325091,"endedAt":1798262325091,"status":"completed","text":"核对借阅编号"}}');
INSERT INTO events VALUES('36d56bed-1d62-4347-ab8b-73c614de8999',8,'{"type":"UsageUpdated","sessionId":"36d56bed-1d62-4347-ab8b-73c614de8999","seq":8,"runId":"aa9ff977-26a1-488f-a0c3-23b67b03524e","inputTokens":3,"outputTokens":7}');
INSERT INTO events VALUES('36d56bed-1d62-4347-ab8b-73c614de8999',9,'{"type":"TurnEnded","sessionId":"36d56bed-1d62-4347-ab8b-73c614de8999","seq":9,"turnId":"d15fc513-e270-4733-ba73-ad2fcdb3e1df","status":"completed","endedAt":1798262325091}');
INSERT INTO events VALUES('89837473-bc88-4cfd-a150-b6ffba70bc88',14,'{"type":"ItemUpdated","sessionId":"89837473-bc88-4cfd-a150-b6ffba70bc88","seq":14,"item":{"type":"delegation","id":"01bc9044-ab22-4ac1-8ea4-63852fdcd784","startedAt":1798262325085,"status":"running","delegation":{"type":"Delegation","id":"books","rootSessionId":"89837473-bc88-4cfd-a150-b6ffba70bc88","parentSessionId":"89837473-bc88-4cfd-a150-b6ffba70bc88","childSessionId":"36d56bed-1d62-4347-ab8b-73c614de8999","depth":1,"canDelegate":false,"deviceId":"c0af299d-3d02-4600-8af5-53eb0aa8dc89","runtimeId":"c0af299d-3d02-4600-8af5-53eb0aa8dc89:fake:test","projectId":"work","state":"reported","permissionMode":"auto","revision":1},"task":"核对借阅编号","notification":"none"}}');
INSERT INTO events VALUES('89837473-bc88-4cfd-a150-b6ffba70bc88',15,'{"type":"ItemUpdated","sessionId":"89837473-bc88-4cfd-a150-b6ffba70bc88","seq":15,"item":{"type":"delegation","id":"01bc9044-ab22-4ac1-8ea4-63852fdcd784","startedAt":1798262325085,"endedAt":1798262325092,"status":"completed","delegation":{"type":"Delegation","id":"books","rootSessionId":"89837473-bc88-4cfd-a150-b6ffba70bc88","parentSessionId":"89837473-bc88-4cfd-a150-b6ffba70bc88","childSessionId":"36d56bed-1d62-4347-ab8b-73c614de8999","depth":1,"canDelegate":false,"deviceId":"c0af299d-3d02-4600-8af5-53eb0aa8dc89","runtimeId":"c0af299d-3d02-4600-8af5-53eb0aa8dc89:fake:test","projectId":"work","state":"completed","permissionMode":"auto","revision":1},"task":"核对借阅编号","notification":"none"}}');
INSERT INTO events VALUES('22229ea9-f5b9-4d52-9337-d8402745f83a',1,'{"type":"SessionCreated","sessionId":"22229ea9-f5b9-4d52-9337-d8402745f83a","seq":1,"session":{"type":"Session","id":"22229ea9-f5b9-4d52-9337-d8402745f83a","projectId":"work","runtimeId":"c0af299d-3d02-4600-8af5-53eb0aa8dc89:fake:test","kind":"main","readOnly":false,"canDelegate":true,"unattended":false,"config":{},"workspace":{"path":"/sample","branch":"sample","worktree":false},"createdAt":1798262325095,"updatedAt":1798262325095}}');
INSERT INTO events VALUES('22229ea9-f5b9-4d52-9337-d8402745f83a',2,'{"type":"RunStarted","sessionId":"22229ea9-f5b9-4d52-9337-d8402745f83a","seq":2,"run":{"type":"Run","id":"23f7120a-ee47-4394-be38-b7999e03de70","sessionId":"22229ea9-f5b9-4d52-9337-d8402745f83a","runtimeId":"c0af299d-3d02-4600-8af5-53eb0aa8dc89:fake:test","nativeSessionId":"73deaa5a-f4e1-4a8f-933e-35c975559c71","status":"running"}}');
INSERT INTO events VALUES('22229ea9-f5b9-4d52-9337-d8402745f83a',3,'{"type":"SessionUpdated","sessionId":"22229ea9-f5b9-4d52-9337-d8402745f83a","seq":3,"session":{"type":"Session","id":"22229ea9-f5b9-4d52-9337-d8402745f83a","projectId":"work","runtimeId":"c0af299d-3d02-4600-8af5-53eb0aa8dc89:fake:test","title":"approve","titleSource":"prompt","kind":"main","readOnly":false,"canDelegate":true,"unattended":false,"config":{},"workspace":{"path":"/sample","branch":"sample","worktree":false},"createdAt":1798262325095,"updatedAt":1798262325095}}');
INSERT INTO events VALUES('22229ea9-f5b9-4d52-9337-d8402745f83a',4,'{"type":"TurnStarted","sessionId":"22229ea9-f5b9-4d52-9337-d8402745f83a","seq":4,"turn":{"type":"Turn","id":"3903e3fa-d4ff-47e6-b30e-7f84ce741534","runId":"23f7120a-ee47-4394-be38-b7999e03de70","text":"approve","config":{},"status":"running","startedAt":1798262325097}}');
INSERT INTO events VALUES('22229ea9-f5b9-4d52-9337-d8402745f83a',5,'{"type":"ItemAdded","sessionId":"22229ea9-f5b9-4d52-9337-d8402745f83a","seq":5,"item":{"type":"userMessage","id":"2f0bef2c-a01f-496b-8a86-f0022dbf1b3c","turnId":"3903e3fa-d4ff-47e6-b30e-7f84ce741534","startedAt":1798262325097,"status":"completed","text":"approve"}}');
INSERT INTO events VALUES('22229ea9-f5b9-4d52-9337-d8402745f83a',6,'{"type":"ItemAdded","sessionId":"22229ea9-f5b9-4d52-9337-d8402745f83a","seq":6,"item":{"type":"tool","id":"3903e3fa-d4ff-47e6-b30e-7f84ce741534:tool","turnId":"3903e3fa-d4ff-47e6-b30e-7f84ce741534","startedAt":1798262325097,"status":"pending","kind":"read","title":"read","rawInput":null,"locations":[],"content":[]}}');
INSERT INTO events VALUES('22229ea9-f5b9-4d52-9337-d8402745f83a',7,'{"type":"ItemAdded","sessionId":"22229ea9-f5b9-4d52-9337-d8402745f83a","seq":7,"item":{"type":"approval","id":"22229ea9-f5b9-4d52-9337-d8402745f83a:2f6bb251-89f2-4db6-a500-31228884b682","turnId":"3903e3fa-d4ff-47e6-b30e-7f84ce741534","parentItemId":"3903e3fa-d4ff-47e6-b30e-7f84ce741534:tool","startedAt":1798262325098,"status":"pending","prompt":"Read file?","options":["allowOnce","deny"]}}');
CREATE TABLE commands (
    request_id TEXT PRIMARY KEY, command TEXT NOT NULL, response TEXT NOT NULL
  ) STRICT;
INSERT INTO commands VALUES('39f6d237-f94a-43cb-9c10-c60d918fee2e','{"type":"CreateSession","runtimeId":"c0af299d-3d02-4600-8af5-53eb0aa8dc89:fake:test","plugins":[{"pluginId":"boss","projectIds":["work"]}],"title":"图书馆"}','{"type":"Response","requestId":"39f6d237-f94a-43cb-9c10-c60d918fee2e","result":{"type":"Session","id":"a86bfa32-381c-40ee-9e5c-a1ccebb5882c","projectId":"scratch:a86bfa32-381c-40ee-9e5c-a1ccebb5882c","runtimeId":"c0af299d-3d02-4600-8af5-53eb0aa8dc89:fake:test","title":"图书馆","titleSource":"user","plugins":[{"pluginId":"boss","projectIds":["work"]}],"kind":"main","readOnly":false,"canDelegate":true,"unattended":false,"config":{},"workspace":{"path":"/sample/agents/a86bfa32-381c-40ee-9e5c-a1ccebb5882c"},"createdAt":1798262325044,"updatedAt":1798262325044}}');
INSERT INTO commands VALUES('7c265977-a617-436b-ab3e-8ab132d29b99','{"type":"OpenTopic","sessionId":"a86bfa32-381c-40ee-9e5c-a1ccebb5882c","message":{"text":"讨论借阅期限"}}','{"type":"Response","requestId":"7c265977-a617-436b-ab3e-8ab132d29b99","result":{"type":"Session","kind":"main","readOnly":false,"id":"b53cdc77-8201-4747-bc22-af29b8b12688","projectId":"scratch:a86bfa32-381c-40ee-9e5c-a1ccebb5882c","runtimeId":"c0af299d-3d02-4600-8af5-53eb0aa8dc89:fake:test","config":{},"topicOf":"a86bfa32-381c-40ee-9e5c-a1ccebb5882c","canDelegate":false,"unattended":false,"plugins":[],"workspace":{"path":"/sample/agents/a86bfa32-381c-40ee-9e5c-a1ccebb5882c"},"createdAt":1798262325049,"updatedAt":1798262325049}}');
INSERT INTO commands VALUES('625e3e9a-e093-4b82-9573-f749518c652d','{"type":"CreateSession","projectId":"work","runtimeId":"c0af299d-3d02-4600-8af5-53eb0aa8dc89:fake:test"}','{"type":"Response","requestId":"625e3e9a-e093-4b82-9573-f749518c652d","result":{"type":"Session","id":"89837473-bc88-4cfd-a150-b6ffba70bc88","projectId":"work","runtimeId":"c0af299d-3d02-4600-8af5-53eb0aa8dc89:fake:test","kind":"main","readOnly":false,"canDelegate":true,"unattended":false,"config":{},"workspace":{"path":"/sample","worktree":false,"branch":"sample"},"createdAt":1798262325065,"updatedAt":1798262325065}}');
INSERT INTO commands VALUES('434bc48c-d56b-468b-b584-3d6c9038dd9c','{"type":"SendTurn","sessionId":"89837473-bc88-4cfd-a150-b6ffba70bc88","attachments":["f8935063-d108-4871-a236-d4b23dfbe153"],"text":"整理借阅记录"}','{"type":"Response","requestId":"434bc48c-d56b-468b-b584-3d6c9038dd9c","result":{"type":"Turn","id":"67fa5835-8e38-4a9a-b519-1102fc118022","runId":"bde1c64a-6efb-49f0-a256-f2b0c2d1db6f","text":"整理借阅记录","config":{},"status":"running","startedAt":1798262325071}}');
INSERT INTO commands VALUES('1ea90277-14ef-45dc-9e90-a543390cd700','{"type":"CreateSession","projectId":"work","runtimeId":"c0af299d-3d02-4600-8af5-53eb0aa8dc89:fake:test"}','{"type":"Response","requestId":"1ea90277-14ef-45dc-9e90-a543390cd700","result":{"type":"Session","id":"22229ea9-f5b9-4d52-9337-d8402745f83a","projectId":"work","runtimeId":"c0af299d-3d02-4600-8af5-53eb0aa8dc89:fake:test","kind":"main","readOnly":false,"canDelegate":true,"unattended":false,"config":{},"workspace":{"path":"/sample","worktree":false,"branch":"sample"},"createdAt":1798262325095,"updatedAt":1798262325095}}');
INSERT INTO commands VALUES('0d486cd3-0a91-483e-8cd4-544a18718594','{"type":"SendTurn","sessionId":"22229ea9-f5b9-4d52-9337-d8402745f83a","text":"approve"}','{"type":"Response","requestId":"0d486cd3-0a91-483e-8cd4-544a18718594","result":{"type":"Turn","id":"3903e3fa-d4ff-47e6-b30e-7f84ce741534","runId":"23f7120a-ee47-4394-be38-b7999e03de70","text":"approve","config":{},"status":"running","startedAt":1798262325097}}');
CREATE TABLE items (
    session_id TEXT NOT NULL REFERENCES sessions(id), id TEXT NOT NULL,
    turn_id TEXT REFERENCES turns(id), status TEXT NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY (session_id, id)
  ) STRICT;
INSERT INTO items VALUES('b53cdc77-8201-4747-bc22-af29b8b12688','45490d4f-4d88-405e-b180-d8b0ab136bcb','9b817580-685b-4428-8895-349264bb2f24','completed','{"type":"userMessage","id":"45490d4f-4d88-405e-b180-d8b0ab136bcb","turnId":"9b817580-685b-4428-8895-349264bb2f24","startedAt":1798262325052,"status":"completed","text":"讨论借阅期限"}');
INSERT INTO items VALUES('b53cdc77-8201-4747-bc22-af29b8b12688','9b817580-685b-4428-8895-349264bb2f24:b612a28c-323c-47c4-82b3-02f6d5b257d8','9b817580-685b-4428-8895-349264bb2f24','completed','{"type":"agentMessage","id":"9b817580-685b-4428-8895-349264bb2f24:b612a28c-323c-47c4-82b3-02f6d5b257d8","turnId":"9b817580-685b-4428-8895-349264bb2f24","startedAt":1798262325059,"endedAt":1798262325060,"status":"completed","text":"讨论借阅期限"}');
INSERT INTO items VALUES('89837473-bc88-4cfd-a150-b6ffba70bc88','fc7b2291-b7e0-4582-b485-35b66a16acea','67fa5835-8e38-4a9a-b519-1102fc118022','completed','{"type":"userMessage","id":"fc7b2291-b7e0-4582-b485-35b66a16acea","turnId":"67fa5835-8e38-4a9a-b519-1102fc118022","startedAt":1798262325071,"status":"completed","attachments":[{"id":"f8935063-d108-4871-a236-d4b23dfbe153","name":"list.txt","mimeType":"text/plain","size":4}],"text":"整理借阅记录"}');
INSERT INTO items VALUES('89837473-bc88-4cfd-a150-b6ffba70bc88','67fa5835-8e38-4a9a-b519-1102fc118022:95739090-d6d3-4e12-b512-e13f191dc2b3','67fa5835-8e38-4a9a-b519-1102fc118022','completed','{"type":"agentMessage","id":"67fa5835-8e38-4a9a-b519-1102fc118022:95739090-d6d3-4e12-b512-e13f191dc2b3","turnId":"67fa5835-8e38-4a9a-b519-1102fc118022","startedAt":1798262325073,"endedAt":1798262325074,"status":"completed","text":"整理借阅记录\n\n[Attached: list.txt, saved at /sample/data/attachments/f8935063-d108-4871-a236-d4b23dfbe153/list.txt]"}');
INSERT INTO items VALUES('89837473-bc88-4cfd-a150-b6ffba70bc88','01bc9044-ab22-4ac1-8ea4-63852fdcd784',NULL,'completed','{"type":"delegation","id":"01bc9044-ab22-4ac1-8ea4-63852fdcd784","startedAt":1798262325085,"endedAt":1798262325092,"status":"completed","delegation":{"type":"Delegation","id":"books","rootSessionId":"89837473-bc88-4cfd-a150-b6ffba70bc88","parentSessionId":"89837473-bc88-4cfd-a150-b6ffba70bc88","childSessionId":"36d56bed-1d62-4347-ab8b-73c614de8999","depth":1,"canDelegate":false,"deviceId":"c0af299d-3d02-4600-8af5-53eb0aa8dc89","runtimeId":"c0af299d-3d02-4600-8af5-53eb0aa8dc89:fake:test","projectId":"work","state":"completed","permissionMode":"auto","revision":1},"task":"核对借阅编号","notification":"none"}');
INSERT INTO items VALUES('36d56bed-1d62-4347-ab8b-73c614de8999','d3b7dc08-d59f-48c0-8191-755386e1de63','d15fc513-e270-4733-ba73-ad2fcdb3e1df','completed','{"type":"userMessage","id":"d3b7dc08-d59f-48c0-8191-755386e1de63","turnId":"d15fc513-e270-4733-ba73-ad2fcdb3e1df","startedAt":1798262325087,"status":"completed","text":"核对借阅编号"}');
INSERT INTO items VALUES('36d56bed-1d62-4347-ab8b-73c614de8999','d15fc513-e270-4733-ba73-ad2fcdb3e1df:f196e281-befa-4f29-a64a-9f8c0d2d3d69','d15fc513-e270-4733-ba73-ad2fcdb3e1df','completed','{"type":"agentMessage","id":"d15fc513-e270-4733-ba73-ad2fcdb3e1df:f196e281-befa-4f29-a64a-9f8c0d2d3d69","turnId":"d15fc513-e270-4733-ba73-ad2fcdb3e1df","startedAt":1798262325091,"endedAt":1798262325091,"status":"completed","text":"核对借阅编号"}');
INSERT INTO items VALUES('22229ea9-f5b9-4d52-9337-d8402745f83a','2f0bef2c-a01f-496b-8a86-f0022dbf1b3c','3903e3fa-d4ff-47e6-b30e-7f84ce741534','completed','{"type":"userMessage","id":"2f0bef2c-a01f-496b-8a86-f0022dbf1b3c","turnId":"3903e3fa-d4ff-47e6-b30e-7f84ce741534","startedAt":1798262325097,"status":"completed","text":"approve"}');
INSERT INTO items VALUES('22229ea9-f5b9-4d52-9337-d8402745f83a','3903e3fa-d4ff-47e6-b30e-7f84ce741534:tool','3903e3fa-d4ff-47e6-b30e-7f84ce741534','pending','{"type":"tool","id":"3903e3fa-d4ff-47e6-b30e-7f84ce741534:tool","turnId":"3903e3fa-d4ff-47e6-b30e-7f84ce741534","startedAt":1798262325097,"status":"pending","kind":"read","title":"read","rawInput":null,"locations":[],"content":[]}');
INSERT INTO items VALUES('22229ea9-f5b9-4d52-9337-d8402745f83a','22229ea9-f5b9-4d52-9337-d8402745f83a:2f6bb251-89f2-4db6-a500-31228884b682','3903e3fa-d4ff-47e6-b30e-7f84ce741534','pending','{"type":"approval","id":"22229ea9-f5b9-4d52-9337-d8402745f83a:2f6bb251-89f2-4db6-a500-31228884b682","turnId":"3903e3fa-d4ff-47e6-b30e-7f84ce741534","parentItemId":"3903e3fa-d4ff-47e6-b30e-7f84ce741534:tool","startedAt":1798262325098,"status":"pending","prompt":"Read file?","options":["allowOnce","deny"]}');
CREATE TABLE usage (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id), payload TEXT NOT NULL
  ) STRICT;
INSERT INTO usage VALUES('b53cdc77-8201-4747-bc22-af29b8b12688','{"type":"UsageUpdated","sessionId":"b53cdc77-8201-4747-bc22-af29b8b12688","seq":9,"runId":"4ceb1077-4f3d-456b-b7ee-b2dc2eb7fe9a","inputTokens":3,"outputTokens":7}');
INSERT INTO usage VALUES('89837473-bc88-4cfd-a150-b6ffba70bc88','{"type":"UsageUpdated","sessionId":"89837473-bc88-4cfd-a150-b6ffba70bc88","seq":9,"runId":"bde1c64a-6efb-49f0-a256-f2b0c2d1db6f","inputTokens":3,"outputTokens":7}');
INSERT INTO usage VALUES('36d56bed-1d62-4347-ab8b-73c614de8999','{"type":"UsageUpdated","sessionId":"36d56bed-1d62-4347-ab8b-73c614de8999","seq":8,"runId":"aa9ff977-26a1-488f-a0c3-23b67b03524e","inputTokens":3,"outputTokens":7}');
CREATE TABLE runtime_quota (
    runtime_id TEXT PRIMARY KEY, account_hash TEXT NOT NULL, payload TEXT NOT NULL
  ) STRICT;
CREATE TABLE unconfirmed_steers (request_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL) STRICT;
CREATE TABLE hosted_runs (
    source TEXT NOT NULL, id TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY (source, id)
  ) STRICT;
CREATE TABLE delegation_keys (
    session_id TEXT NOT NULL, id TEXT NOT NULL, item_id TEXT NOT NULL, command TEXT NOT NULL,
    PRIMARY KEY (session_id, id), FOREIGN KEY (session_id, item_id) REFERENCES items(session_id, id)
  ) STRICT;
INSERT INTO delegation_keys VALUES('89837473-bc88-4cfd-a150-b6ffba70bc88','books','01bc9044-ab22-4ac1-8ea4-63852fdcd784','{"type":"Delegate","sessionId":"89837473-bc88-4cfd-a150-b6ffba70bc88","delegationId":"books","targetRuntimeId":"c0af299d-3d02-4600-8af5-53eb0aa8dc89:fake:test","canDelegate":false,"task":"核对借阅编号","notification":"none"}');
CREATE TABLE reports (
    session_id TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL,
    turn_id TEXT NOT NULL, pending TEXT, delivered_to TEXT,
    PRIMARY KEY (session_id, id, revision), UNIQUE (session_id, id, turn_id),
    FOREIGN KEY (session_id, id) REFERENCES delegation_keys(session_id, id)
  ) STRICT;
INSERT INTO reports VALUES('89837473-bc88-4cfd-a150-b6ffba70bc88','books',1,'d15fc513-e270-4733-ba73-ad2fcdb3e1df',NULL,NULL);
CREATE TABLE task_results (
    turn_id TEXT PRIMARY KEY REFERENCES turns(id), result TEXT,
    work_turn TEXT UNIQUE REFERENCES turns(id), work_text TEXT
  ) STRICT;
CREATE TABLE session_messages (
    id INTEGER PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id), plugin_id TEXT, text TEXT NOT NULL,
    delegation_id TEXT, revision INTEGER, state TEXT NOT NULL DEFAULT 'pending',
    UNIQUE (session_id, plugin_id, delegation_id, revision)
  ) STRICT;
CREATE TABLE topic_messages (
    message_id INTEGER PRIMARY KEY REFERENCES session_messages(id) ON DELETE CASCADE, topic_id TEXT NOT NULL REFERENCES sessions(id),
    item_id TEXT NOT NULL
  ) STRICT;
CREATE TABLE agent_messages (
    session_id TEXT NOT NULL, item_id TEXT NOT NULL, PRIMARY KEY (session_id, item_id),
    FOREIGN KEY (session_id, item_id) REFERENCES items(session_id, id)
  ) STRICT;
INSERT INTO agent_messages VALUES('36d56bed-1d62-4347-ab8b-73c614de8999','d3b7dc08-d59f-48c0-8191-755386e1de63');
CREATE TABLE session_tools (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id), enabled INTEGER NOT NULL
  ) STRICT;
INSERT INTO session_tools VALUES('a86bfa32-381c-40ee-9e5c-a1ccebb5882c',1);
INSERT INTO session_tools VALUES('b53cdc77-8201-4747-bc22-af29b8b12688',1);
INSERT INTO session_tools VALUES('89837473-bc88-4cfd-a150-b6ffba70bc88',1);
INSERT INTO session_tools VALUES('22229ea9-f5b9-4d52-9337-d8402745f83a',1);
CREATE TABLE unsent_turns (turn_id TEXT PRIMARY KEY REFERENCES turns(id)) STRICT;
CREATE TABLE turn_questions (turn_id TEXT PRIMARY KEY REFERENCES turns(id), item_id TEXT NOT NULL) STRICT;
CREATE TABLE native_points (
    turn_id TEXT NOT NULL REFERENCES turns(id), item_id TEXT NOT NULL, native_id TEXT NOT NULL,
    PRIMARY KEY (turn_id, item_id)
  ) STRICT;
CREATE TABLE fork_messages (
    session_id TEXT NOT NULL REFERENCES sessions(id), position INTEGER NOT NULL,
    item_id TEXT NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL,
    PRIMARY KEY (session_id, position)
  ) STRICT;
CREATE TABLE replay (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id), run_id TEXT NOT NULL REFERENCES runs(id),
    omitted_through INTEGER NOT NULL, prompt TEXT NOT NULL, sent INTEGER NOT NULL
  ) STRICT;
CREATE TABLE native_instructions (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id), native_id TEXT NOT NULL, payload TEXT NOT NULL
  ) STRICT;
INSERT INTO native_instructions VALUES('b53cdc77-8201-4747-bc22-af29b8b12688','b105eb95-56cb-4132-a1ea-b87a06b4f0ae','{"system":[{"source":"tenon","name":"topic","text":"You are in a topic: a side conversation of Domo, the user''s Super Agent \"图书馆\". Your job is to settle one matter with the user.\n- Leave implementation and delegation to the main conversation. Document the outcome where requested.\n- Check facts yourself. Read files, the main conversation, tasks or memory as needed. Use native subagents for broad searches.\n- Ask only for the user''s decisions. Defer any question another answer could make irrelevant, even if phrased conditionally. Use ask_questions for up to 4 independent decisions, then end your turn.\n- Reassess after each reply. Flag conflicts with earlier decisions immediately. Ask again about important omissions. Otherwise use your recommendation and mark it as your choice in the conclusion.\n- Once settled, call submit_topic without asking for confirmation. Include the conclusion, evidence, open issues and paths you wrote."}],"known":[{"source":"tenon","name":"topic","text":"You are in a topic: a side conversation of Domo, the user''s Super Agent \"图书馆\". Your job is to settle one matter with the user.\n- Leave implementation and delegation to the main conversation. Document the outcome where requested.\n- Check facts yourself. Read files, the main conversation, tasks or memory as needed. Use native subagents for broad searches.\n- Ask only for the user''s decisions. Defer any question another answer could make irrelevant, even if phrased conditionally. Use ask_questions for up to 4 independent decisions, then end your turn.\n- Reassess after each reply. Flag conflicts with earlier decisions immediately. Ask again about important omissions. Otherwise use your recommendation and mark it as your choice in the conclusion.\n- Once settled, call submit_topic without asking for confirmation. Include the conclusion, evidence, open issues and paths you wrote."}]}');
INSERT INTO native_instructions VALUES('89837473-bc88-4cfd-a150-b6ffba70bc88','8ec31e2e-7b1c-40ab-acc6-4c963c44f64d','{"system":[],"known":[]}');
INSERT INTO native_instructions VALUES('36d56bed-1d62-4347-ab8b-73c614de8999','2ac2dd78-27db-4f4f-b538-b44bf19e1b33','{"system":[],"known":[]}');
INSERT INTO native_instructions VALUES('22229ea9-f5b9-4d52-9337-d8402745f83a','73deaa5a-f4e1-4a8f-933e-35c975559c71','{"system":[],"known":[]}');
CREATE TABLE attachments (
    id TEXT PRIMARY KEY, payload TEXT NOT NULL, sent INTEGER NOT NULL DEFAULT 0
  ) STRICT;
INSERT INTO attachments VALUES('f8935063-d108-4871-a236-d4b23dfbe153','{"id":"f8935063-d108-4871-a236-d4b23dfbe153","name":"list.txt","size":4,"mimeType":"text/plain"}',1);
CREATE TABLE avatars (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id), id TEXT NOT NULL, mime_type TEXT NOT NULL, bytes BLOB NOT NULL
  ) STRICT;
CREATE TABLE project_avatars (
    project_id TEXT PRIMARY KEY, id TEXT NOT NULL, mime_type TEXT NOT NULL, bytes BLOB NOT NULL
  ) STRICT;
CREATE TABLE usage_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL REFERENCES sessions(id),
    at INTEGER NOT NULL, payload TEXT NOT NULL
  ) STRICT;
CREATE TABLE workspaces (id TEXT PRIMARY KEY, payload TEXT NOT NULL) STRICT;
CREATE TABLE remote_links (
    session_id TEXT NOT NULL, id TEXT NOT NULL, peer_id TEXT NOT NULL, request TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 0, change_seq INTEGER NOT NULL DEFAULT 0, partial TEXT,
    PRIMARY KEY (session_id, id),
    FOREIGN KEY (session_id, id) REFERENCES delegation_keys(session_id, id)
  ) STRICT;
CREATE TABLE remote_received (
    session_id TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL,
    change_seq INTEGER NOT NULL, acked INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (session_id, id, revision), UNIQUE (session_id, id, change_seq),
    FOREIGN KEY (session_id, id, revision) REFERENCES reports(session_id, id, revision)
  ) STRICT;
CREATE TABLE remote_cancel_requests (
    session_id TEXT NOT NULL, id TEXT NOT NULL, cancel_id TEXT NOT NULL, pending INTEGER NOT NULL,
    PRIMARY KEY (session_id, id, cancel_id),
    FOREIGN KEY (session_id, id) REFERENCES remote_links(session_id, id)
  ) STRICT;
CREATE TABLE remote_delegations (
    source_peer_id TEXT NOT NULL, parent_id TEXT NOT NULL, id TEXT NOT NULL,
    child_id TEXT NOT NULL UNIQUE, payload TEXT NOT NULL,
    PRIMARY KEY (source_peer_id, parent_id, id)
  ) STRICT;
CREATE TABLE remote_changes (
    child_id TEXT NOT NULL REFERENCES remote_delegations(child_id),
    change_seq INTEGER NOT NULL, payload TEXT NOT NULL,
    revision INTEGER, turn_id TEXT REFERENCES turns(id), acked INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (child_id, change_seq), UNIQUE (child_id, revision), UNIQUE (child_id, turn_id),
    CHECK ((revision IS NULL) = (turn_id IS NULL))
  ) STRICT;
CREATE TABLE remote_messages (
    child_id TEXT NOT NULL REFERENCES remote_delegations(child_id), message_id TEXT NOT NULL,
    request TEXT NOT NULL, delivered INTEGER NOT NULL, PRIMARY KEY (child_id, message_id)
  ) STRICT;
CREATE TABLE remote_cancels (
    child_id TEXT NOT NULL REFERENCES remote_delegations(child_id), cancel_id TEXT NOT NULL,
    PRIMARY KEY (child_id, cancel_id)
  ) STRICT;
CREATE INDEX runs_by_session ON runs(session_id);
CREATE UNIQUE INDEX current_run ON runs(session_id) WHERE status IS NULL;
CREATE INDEX turns_by_run ON turns(run_id);
CREATE UNIQUE INDEX current_turn ON turns(run_id) WHERE status IS NULL;
CREATE INDEX open_items ON items(turn_id) WHERE status IN ('pending', 'running');
CREATE INDEX dialogs_by_tool ON items(turn_id, CAST(json_extract(payload, '$.parentItemId') AS TEXT))
    WHERE json_extract(payload, '$.type') IN ('approval','question');
CREATE INDEX pending_items ON items(session_id) WHERE status = 'pending';
CREATE INDEX items_by_session ON items(session_id);
CREATE INDEX open_items_by_session ON items(session_id) WHERE status IN ('pending', 'running');
CREATE INDEX pending_reports ON reports(session_id) WHERE pending IS NOT NULL;
CREATE INDEX usage_requests_by_session ON usage_requests(session_id, id);
COMMIT;
