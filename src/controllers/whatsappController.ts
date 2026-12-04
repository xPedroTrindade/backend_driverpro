// =============================================================================
// Integração WhatsApp (chamada pelo n8n, autenticada por integrationAuth).
//   POST /api/integrations/whatsapp/requests           pedido do passageiro
//   POST /api/integrations/whatsapp/rides/:rideId/reply aceite ou recusa
//   GET  /api/integrations/whatsapp/rides?telefone=     pedidos em aberto + motorista
//   GET  /api/integrations/whatsapp/addresses?q=        sugestões de endereço
// As regras de negócio são as mesmas do app (rideService): o n8n só repassa.
// =============================================================================
import { Request, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { parseDate, parseTime, formatDate, formatTime } from '../lib/serialize';
import { isUuid, isExclusionViolation } from '../lib/errors';
import { hojeBrasil } from '../lib/time';
import * as rideService from '../services/rideService';
import { distanceByAddress, autocomplete } from '../services/maps';
import { contatoPorTelefone, codigoDaCorrida, emailDoContato } from '../services/whatsapp';
import { Prisma } from '@prisma/client';

// Só dígitos, com DDI (formato do WhatsApp: 5511999999999).
const telefone = z.preprocess(
  (v) => (typeof v === 'string' ? v.replace(/\D/g, '') : v),
  z.string().regex(/^\d{10,15}$/, 'Telefone inválido.'),
);

const requestSchema = z.object({
  telefone,
  nome: z.string().trim().min(2).max(80).optional(),
  origem: z.string().trim().min(3, 'Informe a origem.'),
  destino: z.string().trim().min(3, 'Informe o destino.'),
  data: z.string().date('Data inválida. Use YYYY-MM-DD.'),
  hora: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Hora inválida. Use HH:MM.'),
  distanciaKm: z.number().positive().optional(),
});

const replySchema = z.object({
  telefone,
  resposta: z.enum(['aceitar', 'recusar'], { message: 'Resposta deve ser "aceitar" ou "recusar".' }),
});

const HORARIO_OCUPADO = 'O motorista já tem uma corrida neste dia e horário.';

const resumo = (ride: { id: string; status: string; valor: unknown; origem: string; destino: string; data: Date; hora: Date; distanciaKm: unknown }) => ({
  rideId: ride.id,
  codigo: codigoDaCorrida(ride.id),
  status: ride.status,
  valor: Number(ride.valor),
  origem: ride.origem,
  destino: ride.destino,
  data: formatDate(ride.data),
  hora: formatTime(ride.hora),
  distanciaKm: Number(ride.distanciaKm),
});

// MVP: o número do bot atende um motorista (WHATSAPP_DRIVER_ID no ambiente).
async function motoristaDaIntegracao() {
  const driverId = process.env.WHATSAPP_DRIVER_ID;
  if (!driverId || !isUuid(driverId)) return null;
  return prisma.driver.findUnique({
    where: { id: driverId },
    select: { id: true, userId: true, user: { select: { nome: true, telefone: true } } },
  });
}
const SEM_MOTORISTA = 'Integração sem motorista configurado.';

// Telefone salvo no cadastro -> número para link wa.me (com DDI 55 se faltar).
const numeroWhatsapp = (tel: string) => {
  const d = tel.replace(/\D/g, '');
  return d.length === 10 || d.length === 11 ? `55${d}` : d;
};

// Corridas que ainda importam para o passageiro no WhatsApp.
const STATUS_ABERTOS = ['aguardando_orcamento', 'aguardando_confirmacao', 'confirmada', 'em_andamento'] as const;

// GET /api/integrations/whatsapp/rides?telefone=5519...
// "Meus pedidos" e "Falar com o motorista" do menu do bot.
export const listRidesWhatsapp = async (req: Request, res: Response): Promise<void> => {
  try {
    const tel = telefone.parse(req.query.telefone);
    const driver = await motoristaDaIntegracao();
    if (!driver) { res.status(503).json({ error: SEM_MOTORISTA }); return; }

    const rides = await prisma.ride.findMany({
      where: { passageiro: { email: emailDoContato(tel) }, status: { in: [...STATUS_ABERTOS] } },
      orderBy: [{ data: 'asc' }, { hora: 'asc' }],
      take: 10,
    });
    res.json({
      motorista: { nome: driver.user.nome, whatsapp: numeroWhatsapp(driver.user.telefone) },
      corridas: rides.map(resumo),
    });
  } catch (err: any) {
    if (err.name === 'ZodError') { res.status(422).json({ error: err.issues[0].message }); return; }
    console.error('Erro na integração WhatsApp (pedidos):', err);
    res.status(500).json({ error: 'Erro interno do servidor.' });
  }
};

const enderecoSchema = z.string().trim().min(3, 'Digite pelo menos 3 letras do endereço.').max(200);

// GET /api/integrations/whatsapp/addresses?q=rua tal 100 indaiatuba
// Sugestões para o passageiro escolher numa lista (evita endereço que não existe).
export const addressSuggestionsWhatsapp = async (req: Request, res: Response): Promise<void> => {
  try {
    const q = enderecoSchema.parse(req.query.q);
    const sugestoes = (await autocomplete(q)).slice(0, 5).map((s) => ({
      endereco: s.description,
      principal: s.mainText,
      complemento: s.secondaryText,
    }));
    res.json({ sugestoes });
  } catch (err: any) {
    if (err.name === 'ZodError') { res.status(422).json({ error: err.issues[0].message }); return; }
    if (err.status === 502) { res.status(502).json({ error: err.message }); return; }
    console.error('Erro na integração WhatsApp (endereços):', err);
    res.status(500).json({ error: 'Erro interno do servidor.' });
  }
};

// POST /api/integrations/whatsapp/requests
export const requestRideWhatsapp = async (req: Request, res: Response): Promise<void> => {
  try {
    const data = requestSchema.parse(req.body);

    const driver = await motoristaDaIntegracao();
    if (!driver) { res.status(503).json({ error: SEM_MOTORISTA }); return; }

    if (data.data < hojeBrasil()) { res.status(422).json({ error: 'A data já passou.' }); return; }

    const dia = parseDate(data.data);
    const folga = await prisma.unavailablePeriod.findFirst({
      where: { driverId: driver.id, dataInicio: { lte: dia }, dataFim: { gte: dia } },
      select: { id: true },
    });
    if (folga) { res.status(409).json({ error: 'O motorista está indisponível nesta data.' }); return; }

    const distanciaKm = data.distanciaKm ?? await distanceByAddress(data.origem, data.destino);
    if (!distanciaKm) {
      res.status(422).json({ error: 'Não consegui calcular a distância entre os endereços. Confira origem e destino.' });
      return;
    }

    const contato = await contatoPorTelefone(data.telefone, data.nome ?? 'Passageiro WhatsApp', driver.id);

    // Mesma criação do pedido pelo app: notifica o motorista na transação.
    // Mensagem repetida para o mesmo dia/hora cai na EXCLUDE do banco (409).
    const ride = await rideService.createRide({
      driverId: driver.id,
      passageiroId: contato.id,
      passageiroNome: contato.nome,
      origem: data.origem,
      destino: data.destino,
      distanciaKm,
      valor: 0,
      data: dia,
      hora: parseTime(data.hora),
      status: 'aguardando_orcamento',
    }, driver.userId);

    res.status(201).json({ ...resumo(ride), motorista: driver.user.nome });
  } catch (err: any) {
    if (err.name === 'ZodError') { res.status(422).json({ error: err.issues[0].message }); return; }
    if (isExclusionViolation(err)) { res.status(409).json({ error: HORARIO_OCUPADO }); return; }
    console.error('Erro na integração WhatsApp (pedido):', err);
    res.status(500).json({ error: 'Erro interno do servidor.' });
  }
};

// POST /api/integrations/whatsapp/rides/:rideId/reply
export const replyRideWhatsapp = async (req: Request, res: Response): Promise<void> => {
  try {
    const rideId = req.params.rideId as string;
    if (!isUuid(rideId)) { res.status(400).json({ error: 'ID inválido.' }); return; }
    const { telefone: tel, resposta } = replySchema.parse(req.body);

    const ride = await prisma.ride.findUnique({ where: { id: rideId }, include: INCLUDE_RESPOSTA });
    if (!ride) { res.status(404).json({ error: 'Corrida não encontrada.' }); return; }

    // Só o passageiro daquela corrida (pelo telefone) pode responder.
    if (!ride.passageiro || ride.passageiro.telefone.replace(/\D/g, '') !== tel) {
      res.status(403).json({ error: 'Acesso negado.' }); return;
    }
    await aplicarResposta(ride, resposta, res);
  } catch (err: any) {
    if (err.name === 'ZodError') { res.status(422).json({ error: err.issues[0].message }); return; }
    console.error('Erro na integração WhatsApp (resposta):', err);
    res.status(500).json({ error: 'Erro interno do servidor.' });
  }
};

const textReplySchema = replySchema.extend({
  codigo: z.string().trim().regex(/^[0-9a-fA-F]{8}$/, 'Código inválido.').transform((c) => c.toUpperCase()).optional(),
});

// POST /api/integrations/whatsapp/replies — resposta por texto ("SIM" / "NAO" [código]).
// Acha a corrida pelo telefone do passageiro; sem código, só vale se houver UMA pendente.
export const replyByTextWhatsapp = async (req: Request, res: Response): Promise<void> => {
  try {
    const { telefone: tel, resposta, codigo } = textReplySchema.parse(req.body);

    const pendentes = await prisma.ride.findMany({
      where: {
        passageiro: { email: emailDoContato(tel) },
        status: { in: resposta === 'aceitar' ? ['aguardando_confirmacao'] : ['aguardando_orcamento', 'aguardando_confirmacao'] },
      },
      include: INCLUDE_RESPOSTA,
      orderBy: [{ data: 'asc' }, { hora: 'asc' }],
    });
    const candidatas = codigo ? pendentes.filter((r) => codigoDaCorrida(r.id) === codigo) : pendentes;

    if (candidatas.length === 0) {
      res.status(404).json({ error: 'Nenhuma corrida aguardando sua resposta.' }); return;
    }
    if (candidatas.length > 1) {
      res.status(409).json({
        error: 'Você tem mais de uma corrida aguardando resposta. Envie também o código.',
        codigos: candidatas.map((r) => codigoDaCorrida(r.id)),
      });
      return;
    }
    await aplicarResposta(candidatas[0], resposta, res);
  } catch (err: any) {
    if (err.name === 'ZodError') { res.status(422).json({ error: err.issues[0].message }); return; }
    console.error('Erro na integração WhatsApp (resposta por texto):', err);
    res.status(500).json({ error: 'Erro interno do servidor.' });
  }
};

const INCLUDE_RESPOSTA = {
  driver: { select: { userId: true } },
  passageiro: { select: { telefone: true } },
} as const;

type RideComResposta = Prisma.RideGetPayload<{ include: typeof INCLUDE_RESPOSTA }>;

// Aceite confirma; recusa cancela (só enquanto o orçamento está pendente).
// As transições são condicionais ao status lido (rideService): repetição -> 409.
async function aplicarResposta(ride: RideComResposta, resposta: 'aceitar' | 'recusar', res: Response) {
  const { driver, passageiro, ...rideRow } = ride;
  let updated = null;
  if (resposta === 'aceitar') {
    if (ride.status !== 'aguardando_confirmacao') {
      res.status(409).json({ error: 'Esta corrida não está aguardando confirmação.', status: ride.status }); return;
    }
    updated = await rideService.confirmRide(rideRow, driver.userId);
  } else {
    // Resposta tardia não cancela corrida já confirmada.
    if (ride.status !== 'aguardando_orcamento' && ride.status !== 'aguardando_confirmacao') {
      res.status(409).json({ error: 'Esta corrida não pode mais ser recusada.', status: ride.status }); return;
    }
    updated = await rideService.changeRideStatus(ride.id, ride.status, 'cancelada', driver.userId, 'passageiro');
  }

  if (!updated) {
    res.status(409).json({ error: 'A corrida foi alterada por outra ação.' }); return;
  }
  res.json(resumo(updated));
}
