// Contrato da integração WhatsApp (n8n -> API e API -> n8n).
// O passageiro do WhatsApp não tem login: o n8n se autentica com a chave de
// integração (X-Integration-Key) e o passageiro é identificado pelo telefone.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, Server } from 'http';
import type { AddressInfo } from 'net';
import { startApi, stopApi, api, signup, slot, Account, driverStats } from './helpers';

const KEY = 'chave-de-integracao-de-teste';
const H = { 'X-Integration-Key': KEY };
const TEL = '5511988887777';

// Webhook falso do n8n: guarda cada POST recebido.
let hook: Server;
const recebidos: { headers: Record<string, any>; body: any }[] = [];

let driver: Account;

before(async () => {
  process.env.INTEGRATION_API_KEY = KEY;
  hook = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => { recebidos.push({ headers: req.headers, body: JSON.parse(raw) }); res.end('ok'); });
  });
  await new Promise<void>((ok) => hook.listen(0, '127.0.0.1', ok));
  process.env.N8N_QUOTE_WEBHOOK_URL = `http://127.0.0.1:${(hook.address() as AddressInfo).port}/webhook/orcamento`;

  await startApi();
  driver = await signup('motorista', 'MotoristaZap');
  process.env.WHATSAPP_DRIVER_ID = driver.driverId;
});

after(async () => { hook?.close(); await stopApi(); });

const pedido = (extra: object = {}) => ({
  telefone: TEL, nome: 'Maria Zap', origem: 'Rua A, 100', destino: 'Rua B, 200', distanciaKm: 12, ...slot(), ...extra,
});

const pedir = (body: object, headers: Record<string, string> = H) =>
  api('POST', '/api/integrations/whatsapp/requests', { headers, body });

const responder = (rideId: string, resposta: string, telefone = TEL) =>
  api('POST', `/api/integrations/whatsapp/rides/${rideId}/reply`, { headers: H, body: { telefone, resposta } });

const orcar = (rideId: string, valor = 80) =>
  api('PUT', `/api/rides/${rideId}/quote`, { token: driver.token, body: { valor } });

async function esperarWebhook(rideId: string) {
  for (let i = 0; i < 50; i++) {
    const r = recebidos.find((x) => x.body.rideId === rideId);
    if (r) return r;
    await new Promise((ok) => setTimeout(ok, 40));
  }
  return undefined;
}

test('sem chave ou com chave errada a integração responde 401', async () => {
  assert.equal((await pedir(pedido(), {})).status, 401);
  assert.equal((await pedir(pedido(), { 'X-Integration-Key': 'errada' })).status, 401);
});

test('pedido pelo WhatsApp cria corrida aguardando orçamento, sem login do passageiro', async () => {
  const r = await pedir(pedido());
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.status, 'aguardando_orcamento');
  assert.ok(r.body.rideId);
  assert.match(r.body.codigo, /^[0-9A-F]{8}$/);

  // O motorista vê o pedido na agenda e recebe a notificação no app.
  const agenda = await api('GET', `/api/rides/driver/${driver.driverId}`, { token: driver.token });
  const ride = agenda.body.find((x: any) => x._id === r.body.rideId);
  assert.equal(ride.passageiroNome, 'Maria Zap');
  const notifs = await api('GET', '/api/notifications', { token: driver.token });
  assert.ok(notifs.body.some((n: any) => n.tipo === 'nova_corrida'));
});

test('o mesmo telefone reaproveita o mesmo contato de passageiro', async () => {
  const a = await pedir(pedido());
  const b = await pedir(pedido());
  const agenda = await api('GET', `/api/rides/driver/${driver.driverId}`, { token: driver.token });
  const pa = agenda.body.find((x: any) => x._id === a.body.rideId).passageiroId;
  const pb = agenda.body.find((x: any) => x._id === b.body.rideId).passageiroId;
  assert.ok(pa);
  assert.equal(pa, pb);
});

test('mensagem repetida para o mesmo dia e hora não cria outra corrida (409)', async () => {
  const s = slot();
  assert.equal((await pedir(pedido(s))).status, 201);
  const dup = await pedir(pedido(s));
  assert.equal(dup.status, 409);
});

test('pedido inválido: campos faltando, data passada ou sem distância calculável -> 422', async () => {
  assert.equal((await pedir({ telefone: TEL })).status, 422);
  assert.equal((await pedir(pedido({ data: '2020-01-01' }))).status, 422);
  assert.equal((await pedir(pedido({ telefone: 'abc' }))).status, 422);
  // Sem distância e sem chave do Google no ambiente de teste
  const { distanciaKm, ...semDistancia } = pedido();
  const r = await pedir(semDistancia);
  assert.equal(r.status, 422);
  assert.match(r.body.error, /distância/i);
});

test('pedido em dia de folga do motorista -> 409', async () => {
  const p = await api('POST', '/api/unavailable-periods', {
    token: driver.token,
    body: { driverId: driver.driverId, dataInicio: '2031-06-01', dataFim: '2031-06-03', motivo: 'descanso' },
  });
  assert.equal(p.status, 201, JSON.stringify(p.body));
  const r = await pedir(pedido({ data: '2031-06-02', hora: '09:00' }));
  assert.equal(r.status, 409);
});

test('orçamento do motorista dispara o webhook do n8n com telefone e valor', async () => {
  const { body } = await pedir(pedido());
  assert.equal((await orcar(body.rideId, 95)).status, 200);

  const w = await esperarWebhook(body.rideId);
  assert.ok(w, 'webhook não foi chamado');
  assert.equal(w!.headers['x-integration-key'], KEY);
  assert.equal(w!.body.evento, 'orcamento_enviado');
  assert.equal(w!.body.telefone, TEL);
  assert.equal(w!.body.valor, 95);
  assert.equal(w!.body.codigo, body.codigo);
});

test('orçamento de passageiro do app (não WhatsApp) não chama o webhook', async () => {
  const p = await signup('passageiro', 'PassageiroApp');
  const r = await api('POST', '/api/rides/request', {
    token: p.token, body: { driverId: driver.driverId, origem: 'Rua A', destino: 'Rua B', distanciaKm: 5, ...slot() },
  });
  assert.equal((await orcar(r.body._id)).status, 200);
  assert.equal(await esperarWebhook(r.body._id), undefined);
});

test('passageiro aceita pelo WhatsApp: confirmada; repetir o aceite não muda nada (409)', async () => {
  const { body } = await pedir(pedido());
  await orcar(body.rideId);

  const ok = await responder(body.rideId, 'aceitar');
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.status, 'confirmada');
  assert.equal(ok.body.valor, 80);

  assert.equal((await responder(body.rideId, 'aceitar')).status, 409);
  // Resposta tardia de recusa não cancela corrida já confirmada.
  assert.equal((await responder(body.rideId, 'recusar')).status, 409);
});

test('passageiro recusa pelo WhatsApp: cancelada e motorista avisado', async () => {
  const { body } = await pedir(pedido());
  await orcar(body.rideId);
  const r = await responder(body.rideId, 'recusar');
  assert.equal(r.status, 200);
  assert.equal(r.body.status, 'cancelada');
  const notifs = await api('GET', '/api/notifications', { token: driver.token });
  assert.ok(notifs.body.some((n: any) => n.tipo === 'corrida_cancelada' && n.rideId === body.rideId));
});

test('aceitar antes do orçamento -> 409; nada é somado ao motorista', async () => {
  const antes = await driverStats(driver);
  const { body } = await pedir(pedido());
  assert.equal((await responder(body.rideId, 'aceitar')).status, 409);
  assert.deepEqual(await driverStats(driver), antes);
});

test('telefone diferente do passageiro da corrida -> 403', async () => {
  const { body } = await pedir(pedido());
  await orcar(body.rideId);
  assert.equal((await responder(body.rideId, 'aceitar', '5511900000000')).status, 403);
});

// Resposta por texto ("SIM" / "NAO"): o n8n manda telefone + resposta e, se
// houver, o código curto. Sem código, vale a única corrida aguardando resposta.
const responderPorTexto = (body: object) =>
  api('POST', '/api/integrations/whatsapp/replies', { headers: H, body });

test('resposta por texto sem código usa a única corrida aguardando confirmação', async () => {
  const tel = '5511977776666';
  const { body } = await pedir(pedido({ telefone: tel }));
  await orcar(body.rideId, 70);
  const r = await responderPorTexto({ telefone: tel, resposta: 'aceitar' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.rideId, body.rideId);
  assert.equal(r.body.status, 'confirmada');
});

test('resposta por texto com várias corridas pendentes exige o código', async () => {
  const tel = '5511966665555';
  const a = await pedir(pedido({ telefone: tel }));
  const b = await pedir(pedido({ telefone: tel }));
  await orcar(a.body.rideId);
  await orcar(b.body.rideId);

  const ambigua = await responderPorTexto({ telefone: tel, resposta: 'recusar' });
  assert.equal(ambigua.status, 409);
  assert.deepEqual([...ambigua.body.codigos].sort(), [a.body.codigo, b.body.codigo].sort());

  const r = await responderPorTexto({ telefone: tel, resposta: 'recusar', codigo: b.body.codigo.toLowerCase() });
  assert.equal(r.status, 200);
  assert.equal(r.body.rideId, b.body.rideId);
  assert.equal(r.body.status, 'cancelada');
});

test('resposta por texto sem corrida pendente ou com código de outro passageiro -> 404', async () => {
  assert.equal((await responderPorTexto({ telefone: '5511955554444', resposta: 'aceitar' })).status, 404);
  const { body } = await pedir(pedido());
  await orcar(body.rideId);
  const r = await responderPorTexto({ telefone: '5511944443333', resposta: 'aceitar', codigo: body.codigo });
  assert.equal(r.status, 404);
});

// Menu do bot: "Meus pedidos" e "Falar com o motorista".
const meusPedidos = (tel: string, headers: Record<string, string> = H) =>
  api('GET', `/api/integrations/whatsapp/rides?telefone=${tel}`, { headers });

test('meus pedidos lista só as corridas em aberto do telefone, com o contato do motorista', async () => {
  const tel = '5511933332222';
  const a = await pedir(pedido({ telefone: tel }));
  const b = await pedir(pedido({ telefone: tel }));
  await orcar(b.body.rideId, 120);
  const c = await pedir(pedido({ telefone: tel }));
  await responder(c.body.rideId, 'recusar', tel); // cancelada: some da lista
  await pedir(pedido({ telefone: '5511922221111' })); // outro passageiro

  const r = await meusPedidos(tel);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.corridas.map((x: any) => x.rideId).sort(), [a.body.rideId, b.body.rideId].sort());
  const orcada = r.body.corridas.find((x: any) => x.rideId === b.body.rideId);
  assert.equal(orcada.status, 'aguardando_confirmacao');
  assert.equal(orcada.valor, 120);
  assert.equal(orcada.codigo, b.body.codigo);
  // Telefone do cadastro (11999999999) vira número com DDI para o link wa.me
  assert.deepEqual(r.body.motorista, { nome: 'MotoristaZap', whatsapp: '5511999999999' });
});

test('meus pedidos: telefone sem corridas -> lista vazia; telefone inválido -> 422; sem chave -> 401', async () => {
  const r = await meusPedidos('5511911110000');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.corridas, []);
  assert.equal((await meusPedidos('abc')).status, 422);
  assert.equal((await meusPedidos('5511911110000', {})).status, 401);
});

test('sugestões de endereço: valida o texto; sem chave do Google devolve lista vazia', async () => {
  const buscar = (q: string) => api('GET', `/api/integrations/whatsapp/addresses?q=${encodeURIComponent(q)}`, { headers: H });
  assert.equal((await buscar('ab')).status, 422);
  const r = await buscar('Rua A, 100');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body, { sugestoes: [] });
});

// Calculadora do orçamento: custos informados entram no lucro calculado no servidor.
test('orçamento com custos: lucro = valor − combustível − pedágio (consumo do veículo se não vier)', async () => {
  const { body } = await pedir(pedido({ distanciaKm: 100 }));
  const r = await api('PUT', `/api/rides/${body.rideId}/quote`, {
    token: driver.token, body: { valor: 200, consumoMedio: 10, combustivelPreco: 6, pedagio: 20, precoKm: 2 },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.custoCombustivel, 60); // 100 km ÷ 10 km/l × R$ 6
  assert.equal(r.body.custoTotal, 80);
  assert.equal(r.body.lucroLiquido, 120);
  assert.equal(r.body.pedagio, 20);
  assert.equal(r.body.precoKm, 2);

  // Só o valor: sem custos, lucro = valor (comportamento anterior continua valendo)
  const b = await pedir(pedido());
  const s = await orcar(b.body.rideId, 90);
  assert.equal(s.body.lucroLiquido, 90);

  // Custo inválido -> 422
  const c = await pedir(pedido());
  assert.equal((await api('PUT', `/api/rides/${c.body.rideId}/quote`, { token: driver.token, body: { valor: 50, consumoMedio: 0 } })).status, 422);
});

test('estimativa de rota: só o motorista da corrida; sem chave do Google -> 502', async () => {
  const { body } = await pedir(pedido());
  const outro = await signup('motorista', 'OutroMotorista');
  assert.equal((await api('GET', `/api/rides/${body.rideId}/estimate`, { token: outro.token })).status, 403);
  assert.equal((await api('GET', `/api/rides/${body.rideId}/estimate`, { token: driver.token })).status, 502);
  assert.equal((await api('GET', `/api/rides/${body.rideId}/estimate`)).status, 401);
});

test('motorista cancela corrida do WhatsApp: o n8n recebe "corrida_cancelada"', async () => {
  const { body } = await pedir(pedido());
  await orcar(body.rideId);
  const r = await api('PUT', `/api/rides/${body.rideId}/status`, { token: driver.token, body: { status: 'cancelada' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  let w;
  for (let i = 0; i < 50 && !w; i++) {
    w = recebidos.find((x) => x.body.rideId === body.rideId && x.body.evento === 'corrida_cancelada');
    if (!w) await new Promise((ok) => setTimeout(ok, 40));
  }
  assert.ok(w, 'webhook de cancelamento não foi chamado');
  assert.equal(w!.body.telefone, TEL);
  assert.equal(w!.body.codigo, body.codigo);
});

test('recusa do próprio passageiro pelo WhatsApp não gera aviso de cancelamento', async () => {
  const { body } = await pedir(pedido());
  await responder(body.rideId, 'recusar');
  await new Promise((ok) => setTimeout(ok, 300));
  assert.equal(recebidos.some((x) => x.body.rideId === body.rideId && x.body.evento === 'corrida_cancelada'), false);
});

// Edição da corrida pelo motorista (o cliente pediu para mudar data, hora, endereço...).
const editar = (rideId: string, body: object, token = driver.token) =>
  api('PUT', `/api/rides/${rideId}`, { token, body });

test('motorista edita data e horário: corrida atualizada e o passageiro do WhatsApp é avisado', async () => {
  const { body } = await pedir(pedido());
  await orcar(body.rideId);
  const novo = slot();
  const r = await editar(body.rideId, { data: novo.data, hora: '16:30' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.data, novo.data);
  assert.equal(r.body.hora, '16:30');
  assert.equal(r.body.status, 'aguardando_confirmacao'); // editar não muda o status

  let w;
  for (let i = 0; i < 50 && !w; i++) {
    w = recebidos.find((x) => x.body.rideId === body.rideId && x.body.evento === 'corrida_alterada');
    if (!w) await new Promise((ok) => setTimeout(ok, 40));
  }
  assert.ok(w, 'webhook de alteração não foi chamado');
  assert.equal(w!.body.hora, '16:30');
  assert.equal(w!.body.status, 'aguardando_confirmacao');
  assert.match(w!.body.mudancas, /horário 10:00 → 16:30/);
});

test('editar valor e pedágio recalcula o lucro; endereço novo com distância informada', async () => {
  const { body } = await pedir(pedido({ distanciaKm: 100 }));
  await api('PUT', `/api/rides/${body.rideId}/quote`, {
    token: driver.token, body: { valor: 200, consumoMedio: 10, combustivelPreco: 6, pedagio: 20 },
  });
  let r = await editar(body.rideId, { valor: 250 });
  assert.equal(r.body.valor, 250);
  assert.equal(r.body.lucroLiquido, 170); // 250 − (60 combustível + 20 pedágio)
  r = await editar(body.rideId, { pedagio: 0 });
  assert.equal(r.body.lucroLiquido, 190);
  r = await editar(body.rideId, { destino: 'Rua Nova, 300', distanciaKm: 50 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.destino, 'Rua Nova, 300');
  assert.equal(r.body.distanciaKm, 50);
  assert.equal(r.body.lucroLiquido, 220); // 250 − 30 de combustível
});

test('editar: regras (data passada, folga, horário ocupado, sem orçamento, finalizada, outro motorista)', async () => {
  const { body } = await pedir(pedido());
  assert.equal((await editar(body.rideId, {})).status, 422);
  assert.equal((await editar(body.rideId, { data: '2020-01-01' })).status, 422);
  // Valor antes do orçamento: usa o fluxo de orçamento
  assert.equal((await editar(body.rideId, { valor: 99 })).status, 422);
  // Folga cadastrada em 2031-06-01..03 (teste anterior)
  assert.equal((await editar(body.rideId, { data: '2031-06-02' })).status, 409);
  // Horário já ocupado por outra corrida ativa
  const ocupado = slot();
  assert.equal((await pedir(pedido(ocupado))).status, 201);
  const conflito = await editar(body.rideId, ocupado);
  assert.equal(conflito.status, 409);
  assert.match(conflito.body.error, /horário/);
  // Outro motorista não edita
  const outro = await signup('motorista', 'Intruso');
  assert.equal((await editar(body.rideId, { hora: '11:00' }, outro.token)).status, 403);
  // Cancelada não edita mais
  await responder(body.rideId, 'recusar');
  assert.equal((await editar(body.rideId, { hora: '11:00' })).status, 409);
  // Sem login
  assert.equal((await api('PUT', `/api/rides/${body.rideId}`, { body: { hora: '11:00' } })).status, 401);
});

test('resposta inválida, corrida inexistente ou id malformado', async () => {
  const { body } = await pedir(pedido());
  assert.equal((await responder(body.rideId, 'talvez')).status, 422);
  assert.equal((await responder('00000000-0000-4000-8000-000000000000', 'aceitar')).status, 404);
  assert.equal((await responder('nao-e-uuid', 'aceitar')).status, 400);
});
