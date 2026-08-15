import json,sys,subprocess
d = json.loads(sys.stdin.read())
print(json.dumps(d, ensure_ascii=False))
