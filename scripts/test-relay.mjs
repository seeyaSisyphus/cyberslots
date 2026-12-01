import WebSocket from 'ws';

const HOST_SECRET = process.env.RELAY_HOST_SECRET ?? '';
const HOST_ID = '4d36b8e8-1111-2222-3333-abcdef123456';
const RELAY_URL = 'wss://203.0.113.10.sslip.io/ws';

if (!HOST_SECRET) {
  console.error('缺少 RELAY_HOST_SECRET：先 export RELAY_HOST_SECRET=<你的 Host Secret> 再运行');
  process.exit(1);
}

console.log(`Testing End-to-End Relay Handshake via ${RELAY_URL} ...`);

const hostWs = new WebSocket(`${RELAY_URL}?role=host&id=${HOST_ID}`, {
  headers: {
    Authorization: `Bearer ${HOST_SECRET}`,
  },
});

hostWs.on('open', () => {
  console.log('✅ Host (CyberSlots 桌面端) 注册成功并在线！');

  const clientWs = new WebSocket(`${RELAY_URL}?role=client&id=${HOST_ID}`);

  clientWs.on('open', () => {
    console.log('✅ Client (手机端) 成功连入中继！');

    const req = JSON.stringify({
      v: 1,
      rpc: { jsonrpc: '2.0', id: 1001, method: 'ping', params: { text: 'hello from mobile' } },
    });
    clientWs.send(req);
  });

  hostWs.on('message', (data) => {
    const parsed = JSON.parse(data.toString());
    console.log('📥 Host 收到手机端请求帧:', parsed);

    if (parsed.rpc && parsed.rpc.id === 1001) {
      const resp = JSON.stringify({
        v: 1,
        conn: parsed.conn,
        rpc: { jsonrpc: '2.0', id: 1001, result: { pong: true, time: Date.now() } },
      });
      hostWs.send(resp);
    }
  });

  clientWs.on('message', (data) => {
    const parsed = JSON.parse(data.toString());
    console.log('📱 Client 收到桌面端响应帧:', parsed);

    if (parsed.rpc && parsed.rpc.id === 1001 && parsed.rpc.result?.pong) {
      console.log('🎉 双向端到端中继透传测试 100% 成功！');
      hostWs.close();
      clientWs.close();
      process.exit(0);
    }
  });

  clientWs.on('error', (e) => {
    console.error('Client error:', e.message);
    process.exit(1);
  });
});

hostWs.on('error', (e) => {
  console.error('Host error:', e.message);
  process.exit(1);
});
