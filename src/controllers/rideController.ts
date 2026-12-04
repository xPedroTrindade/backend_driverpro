import { Request, Response } from 'express';
import { z } from 'zod';
import { RideStatus } from '@prisma/client';
import { AuthenticatedRequest } from '../middlewares/auth';
import { prisma } from '../lib/prisma';
import { serialize, parseDate, parseTime } from '../lib/serialize';
import { isInvalidId, isExclusionViolation } from '../lib/errors';
import * as rideService from '../services/rideService';
import type { Papel } from '../services/rideService';
import { calcularFinanceiro } from '../services/rideFinance';
import { sendMail } from '../services/mailer';
import { avisarOrcamento, avisarPassageiroWhatsapp } from '../services/whatsapp';
import { routeByAddress } from '../services/maps';
import { hojeBrasil } from '../lib/time';

// HH:MM com hora e minuto válidos (o banco guarda TIME de verdade).
const hora = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Hora inválida. Use HH:MM.');

const requestRideSchema = z.object({
  driverId: z.string().min(1),
  origem: z.string().min(2).trim(),
  destino: z.string().min(2).trim(),
  distanciaKm: z.number().positive(),
  data: z.string().date('Data inválida. Use YYYY-MM-DD.'),
  hora,
});

const createRideSchema = z.object({
  driverId: z.string().min(1),
  passageiroId: z.string().optional(),
  passageiroNome: z.string().min(2).trim(),
  origem: z.string().min(2).trim(),
  destino: z.string().min(2).trim(),
  distanciaKm: z.number().positive(),
  valor: z.number().positive(),
  idaVolta: z.boolean().optional(),
  taxaEspera: z.number().nonnegative().optional(),
  pedagio: z.number().nonnegative().optional(),
  consumoMedio: z.number().positive().optional(),
  combustivelPreco: z.number().nonnegative().optional(),
  precoKm: z.number().nonnegative().optional(),
  // custoCombustivel, custoTotal e lucroLiquido NÃO são aceitos do app:
  // o servidor calcula (rideFinance). Se vierem no corpo, o Zod descarta.
  data: z.string().date('Data inválida. Use YYYY-MM-DD.'),
  hora,
});

const statusSchema = z.object({
  status: z.enum(['em_andamento', 'concluida', 'cancelada']),
});

type StatusAlvo = z.infer<typeof statusSchema>['status'];

// Máquina de estados: status atual -> status de destino -> quem pode fazer a transição.
// O papel vem da relação com a corrida (dono do driverId ou passageiroId), não do user.tipo.
// Orçamento e confirmação têm rotas próprias (/quote e /confirm).
const TRANSICOES: Record<RideStatus, Partial<Record<StatusAlvo, Papel[]>>> = {
  aguardando_orcamento:   { cancelada: ['motorista', 'passageiro'] },
  aguardando_confirmacao: { cancelada: ['motorista', 'passageiro'] },
  confirmada:             { em_andamento: ['motorista'], cancelada: ['motorista', 'passageiro'] },
  em_andamento:           { concluida: ['motorista'], cancelada: ['motorista', 'passageiro'] },
  concluida:              {},
  cancelada:              {},
};

const ORDEM_AGENDA = [{ data: 'asc' as const }, { hora: 'asc' as const }];

const HORARIO_OCUPADO = 'O motorista já tem uma corrida neste dia e horário.';

// 5.1 — POST /api/rides
export const createRide = async (req: Request, res: Response): Promise<void> => {
  try {
    const { data, hora, ...rest } = createRideSchema.parse(req.body);

    const driver = await prisma.driver.findUnique({
      where: { id: rest.driverId },
      select: { userId: true, vehicle: { select: { consumoMedio: true } } },
    });
    if (!driver) { res.status(404).json({ error: 'Motorista não encontrado.' }); return; }

    const authReq = req as AuthenticatedRequest;
    if (driver.userId !== authReq.user.id) {
      res.status(403).json({ error: 'Acesso negado.' }); return;
    }

    // Consumo: o informado na corrida ou, se não vier, o do veículo do motorista.
    const consumoMedio = rest.consumoMedio ?? driver.vehicle?.consumoMedio ?? undefined;

    // Corrida manual: o motorista já combinou com o cliente, então nasce confirmada.
    const ride = await rideService.createRide({
      ...rest,
      consumoMedio,
      ...calcularFinanceiro({ ...rest, consumoMedio }),
      data: parseDate(data),
      hora: parseTime(hora),
      status: 'confirmada',
    }, driver.userId);
    res.status(201).json(serialize(ride));
  } catch (err: any) {
    if (err.name === 'ZodError') { res.status(422).json({ error: err.issues[0].message }); return; }
    if (isExclusionViolation(err)) { res.status(409).json({ error: HORARIO_OCUPADO }); return; }
    res.status(500).json({ error: 'Erro interno do servidor.' });
  }
};

// 5.4 — GET /api/rides/driver/:driverId?date=YYYY-MM-DD
export const getRidesByDriver = async (req: Request, res: Response): Promise<void> => {
  try {
    const rides = await prisma.ride.findMany({
      where: {
        driverId: req.params.driverId as string,
        ...(req.query.date ? { data: parseDate(String(req.query.date)) } : {}),
      },
      orderBy: ORDEM_AGENDA,
    });
    res.json(serialize(rides));
  } catch {
    res.status(400).json({ error: 'ID inválido.' });
  }
};

// POST /api/rides/request — passageiro cria agendamento
export const requestRide = async (req: Request, res: Response): Promise<void> => {
  try {
    const data = requestRideSchema.parse(req.body);
    const authReq = req as AuthenticatedRequest;

    const driver = await prisma.driver.findUnique({
      where: { id: data.driverId },
      select: { userId: true, user: { select: { email: true } } },
    });
    if (!driver) { res.status(404).json({ error: 'Motorista não encontrado.' }); return; }

    // Conflito de agenda (1): a data cai numa folga do motorista.
    const dia = parseDate(data.data);
    const folga = await prisma.unavailablePeriod.findFirst({
      where: { driverId: data.driverId, dataInicio: { lte: dia }, dataFim: { gte: dia } },
      select: { id: true },
    });
    if (folga) { res.status(409).json({ error: 'O motorista está indisponível nesta data.' }); return; }

    // O passageiro solicita SEM preço. O motorista envia o orçamento depois.
    // A notificação in-app do motorista nasce na mesma transação (rideService).
    // Conflito de agenda (2): mesmo dia e hora de outra corrida ativa -> EXCLUDE do banco.
    const ride = await rideService.createRide({
      driverId: data.driverId,
      passageiroId: authReq.user.id,
      passageiroNome: authReq.user.nome,
      origem: data.origem,
      destino: data.destino,
      distanciaKm: data.distanciaKm,
      valor: 0,
      data: dia,
      hora: parseTime(data.hora),
      status: 'aguardando_orcamento',
    }, driver.userId);

    // E-mail ao motorista (stub — SMTP pendente).
    if (driver.user.email) {
      await sendMail({
        to: driver.user.email,
        subject: 'Novo pedido de corrida',
        text: `${authReq.user.nome} solicitou uma corrida de ${data.origem} para ${data.destino}. Faça o orçamento no app.`,
      });
    }

    res.status(201).json(serialize(ride));
  } catch (err: any) {
    if (err.name === 'ZodError') { res.status(422).json({ error: err.issues[0].message }); return; }
    if (isExclusionViolation(err)) { res.status(409).json({ error: HORARIO_OCUPADO }); return; }
    res.status(500).json({ error: 'Erro interno do servidor.' });
  }
};

// GET /api/rides/passenger/:userId
export const getRidesByPassenger = async (req: Request, res: Response): Promise<void> => {
  try {
    const authReq = req as AuthenticatedRequest;
    if (req.params.userId !== authReq.user.id) {
      res.status(403).json({ error: 'Acesso negado.' }); return;
    }

    // Status desconhecido não casa com nada (como no Mongo), em vez de erro.
    const status = req.query.status as string | undefined;
    if (status && !(status in RideStatus)) { res.json([]); return; }

    const rides = await prisma.ride.findMany({
      where: { passageiroId: authReq.user.id, ...(status ? { status: status as RideStatus } : {}) },
      // Só o necessário do motorista — sem lucroTotal/totalCorridas
      include: {
        driver: {
          select: { id: true, precoKm: true, user: { select: { id: true, nome: true, avatarUrl: true } } },
        },
      },
      orderBy: ORDEM_AGENDA,
    });

    // Mesmo formato do populate antigo: driverId vira { _id, userId: { _id, nome, avatarUrl }, precoKm }
    res.json(rides.map(({ driver, ...ride }) => ({
      ...serialize(ride),
      driverId: serialize({ id: driver.id, userId: driver.user, precoKm: driver.precoKm }),
    })));
  } catch {
    res.status(400).json({ error: 'ID inválido.' });
  }
};

// Descobre o papel do usuário NESTA corrida (motorista dono ou passageiro da corrida).
async function papelNaCorrida(ride: { driverId: string; passageiroId: string | null }, userId: string) {
  const driver = await prisma.driver.findUnique({ where: { id: ride.driverId }, select: { userId: true } });
  if (driver?.userId === userId) return { papel: 'motorista' as Papel, driverUserId: driver.userId };
  if (ride.passageiroId === userId) return { papel: 'passageiro' as Papel, driverUserId: driver!.userId };
  return null;
}

// PUT /api/rides/:rideId/status
export const updateRideStatus = async (req: Request, res: Response): Promise<void> => {
  try {
    const { status } = statusSchema.parse(req.body);
    const authReq = req as AuthenticatedRequest;

    const ride = await prisma.ride.findUnique({ where: { id: req.params.rideId as string } });
    if (!ride) { res.status(404).json({ error: 'Corrida não encontrada.' }); return; }

    const quem = await papelNaCorrida(ride, authReq.user.id);
    if (!quem) { res.status(403).json({ error: 'Acesso negado.' }); return; }

    const permitidos = TRANSICOES[ride.status]?.[status];
    if (!permitidos) {
      res.status(409).json({ error: `Não é possível mudar a corrida de "${ride.status}" para "${status}".` }); return;
    }
    if (!permitidos.includes(quem.papel)) {
      res.status(403).json({ error: `Apenas o ${permitidos.join(' ou ')} pode fazer esta alteração.` }); return;
    }

    // Transação com update condicional ao status lido (ver rideService).
    const updated = await rideService.changeRideStatus(ride.id, ride.status, status, quem.driverUserId, quem.papel);

    if (!updated) {
      res.status(409).json({ error: 'A corrida foi alterada por outra ação. Atualize e tente novamente.' }); return;
    }
    // Motorista cancelou corrida de passageiro do WhatsApp: o n8n avisa (depois do commit).
    if (status === 'cancelada' && quem.papel === 'motorista') void avisarPassageiroWhatsapp('corrida_cancelada', updated);
    res.json(serialize(updated));
  } catch (err: any) {
    if (err.name === 'ZodError') { res.status(422).json({ error: err.issues[0].message }); return; }
    if (isInvalidId(err)) { res.status(400).json({ error: 'ID inválido.' }); return; }
    res.status(500).json({ error: 'Erro interno do servidor.' });
  }
};

// PUT /api/rides/:rideId/quote — motorista envia o orçamento (preço) da corrida
// Custos opcionais da calculadora do orçamento: entram no cálculo do lucro (feito aqui no servidor).
const quoteSchema = z.object({
  valor: z.number().positive('Informe um valor maior que zero.').max(100000, 'Valor muito alto.'),
  consumoMedio: z.number().positive('Consumo deve ser maior que zero.').max(100).optional(),
  combustivelPreco: z.number().nonnegative().max(100).optional(),
  pedagio: z.number().nonnegative().max(10000).optional(),
  precoKm: z.number().nonnegative().max(1000).optional(),
});

export const quoteRide = async (req: Request, res: Response): Promise<void> => {
  try {
    const { valor, ...custos } = quoteSchema.parse(req.body);
    const authReq = req as AuthenticatedRequest;

    const ride = await prisma.ride.findUnique({ where: { id: req.params.rideId as string } });
    if (!ride) { res.status(404).json({ error: 'Corrida não encontrada.' }); return; }

    // Confere se a corrida pertence ao motorista logado
    const driver = await prisma.driver.findUnique({
      where: { id: ride.driverId },
      select: { userId: true, vehicle: { select: { consumoMedio: true } } },
    });
    if (!driver || driver.userId !== authReq.user.id) {
      res.status(403).json({ error: 'Acesso negado.' }); return;
    }
    if (ride.status !== 'aguardando_orcamento') {
      res.status(409).json({ error: 'Esta corrida não está aguardando orçamento.' }); return;
    }

    // Sem consumo informado, vale o do veículo cadastrado (igual à criação da corrida).
    const consumoMedio = custos.consumoMedio ?? ride.consumoMedio ?? driver.vehicle?.consumoMedio ?? undefined;
    const updated = await rideService.quoteRide(ride, valor, { ...custos, consumoMedio });
    if (!updated) { res.status(409).json({ error: 'Esta corrida não está aguardando orçamento.' }); return; }

    // Passageiro do WhatsApp: o n8n envia o orçamento (depois do commit, sem bloquear).
    void avisarOrcamento(updated);

    res.json(serialize(updated));
  } catch (err: any) {
    if (err.name === 'ZodError') { res.status(422).json({ error: err.issues[0].message }); return; }
    res.status(500).json({ error: 'Erro interno do servidor.' });
  }
};

// PUT /api/rides/:rideId — motorista edita a corrida (o cliente pediu para mudar data, hora, endereço...).
// Só antes de começar. Data passada -> 422; folga ou horário ocupado -> 409; endereço novo
// recalcula a distância pelo Google (se não vier); o lucro é sempre recalculado no servidor.
const EDITAVEIS: RideStatus[] = ['aguardando_orcamento', 'aguardando_confirmacao', 'confirmada'];

const editRideSchema = z.object({
  passageiroNome: z.string().trim().min(2).max(120).optional(),
  origem: z.string().trim().min(3, 'Informe a origem.').optional(),
  destino: z.string().trim().min(3, 'Informe o destino.').optional(),
  distanciaKm: z.number().positive().max(10000).optional(),
  data: z.string().date('Data inválida. Use YYYY-MM-DD.').optional(),
  hora: hora.optional(),
  valor: z.number().positive('Informe um valor maior que zero.').max(100000).optional(),
  pedagio: z.number().nonnegative().max(10000).optional(),
}).refine((d) => Object.values(d).some((v) => v !== undefined), { message: 'Nada para alterar.' });

const brData = (iso: string) => iso.split('-').reverse().join('/');

export const editRide = async (req: Request, res: Response): Promise<void> => {
  try {
    const input = editRideSchema.parse(req.body);
    const authReq = req as AuthenticatedRequest;

    const ride = await prisma.ride.findUnique({ where: { id: req.params.rideId as string } });
    if (!ride) { res.status(404).json({ error: 'Corrida não encontrada.' }); return; }
    const driver = await prisma.driver.findUnique({ where: { id: ride.driverId }, select: { userId: true } });
    if (!driver || driver.userId !== authReq.user.id) { res.status(403).json({ error: 'Acesso negado.' }); return; }

    if (!EDITAVEIS.includes(ride.status)) {
      res.status(409).json({ error: 'Só dá para editar corridas que ainda não começaram.', status: ride.status }); return;
    }
    if (input.valor !== undefined && ride.status === 'aguardando_orcamento') {
      res.status(422).json({ error: 'Esta corrida ainda não tem orçamento: envie o valor pelo orçamento.' }); return;
    }

    // Só o que mudou de verdade entra no resumo e no UPDATE.
    const atual = serialize(ride) as any;
    const mudou = (k: keyof typeof input) => input[k] !== undefined && input[k] !== atual[k];
    const resumo: string[] = [];
    const changes: Record<string, unknown> = {};

    if (mudou('passageiroNome')) changes.passageiroNome = input.passageiroNome;
    if (mudou('data')) {
      if (input.data! < hojeBrasil()) { res.status(422).json({ error: 'A data já passou.' }); return; }
      const folga = await prisma.unavailablePeriod.findFirst({
        where: { driverId: ride.driverId, dataInicio: { lte: parseDate(input.data!) }, dataFim: { gte: parseDate(input.data!) } },
        select: { id: true },
      });
      if (folga) { res.status(409).json({ error: 'Você está indisponível nesta data (folga cadastrada).' }); return; }
      changes.data = parseDate(input.data!);
      resumo.push(`data ${brData(atual.data)} → ${brData(input.data!)}`);
    }
    if (mudou('hora')) { changes.hora = parseTime(input.hora!); resumo.push(`horário ${atual.hora} → ${input.hora}`); }
    if (mudou('origem')) { changes.origem = input.origem; resumo.push(`partida: ${input.origem}`); }
    if (mudou('destino')) { changes.destino = input.destino; resumo.push(`destino: ${input.destino}`); }

    // Endereço novo: distância nova (a informada ou a da rota do Google).
    let distanciaKm = Number(ride.distanciaKm);
    if (input.distanciaKm !== undefined) distanciaKm = input.distanciaKm;
    else if (changes.origem || changes.destino) {
      const rota = await routeByAddress(input.origem ?? ride.origem, input.destino ?? ride.destino);
      if (!rota) { res.status(422).json({ error: 'Não consegui calcular a distância do novo endereço. Confira os endereços.' }); return; }
      distanciaKm = rota.distanceKm;
    }
    if (distanciaKm !== Number(ride.distanciaKm)) changes.distanciaKm = distanciaKm;

    if (mudou('valor')) { changes.valor = input.valor; resumo.push(`valor R$ ${Number(ride.valor).toFixed(2).replace('.', ',')} → R$ ${input.valor!.toFixed(2).replace('.', ',')}`); }
    if (mudou('pedagio')) changes.pedagio = input.pedagio;

    if (Object.keys(changes).length === 0) { res.json(serialize(ride)); return; }

    // Lucro recalculado com os valores finais (distância, valor e pedágio novos).
    if (ride.status !== 'aguardando_orcamento') {
      Object.assign(changes, calcularFinanceiro({
        ...ride,
        distanciaKm,
        valor: (changes.valor as number | undefined) ?? ride.valor,
        pedagio: (changes.pedagio as number | undefined) ?? ride.pedagio,
      }));
    }

    const updated = await rideService.updateRide(ride, changes, resumo.join(', ') || 'detalhes da corrida');
    if (!updated) { res.status(409).json({ error: 'A corrida foi alterada por outra ação. Atualize e tente novamente.' }); return; }

    // Passageiro do WhatsApp recebe a corrida atualizada (depois do commit).
    if (resumo.length) void avisarPassageiroWhatsapp('corrida_alterada', updated, resumo.join('\n'));
    res.json(serialize(updated));
  } catch (err: any) {
    if (err.name === 'ZodError') { res.status(422).json({ error: err.issues[0].message }); return; }
    if (isExclusionViolation(err)) { res.status(409).json({ error: HORARIO_OCUPADO }); return; }
    if (isInvalidId(err)) { res.status(400).json({ error: 'ID inválido.' }); return; }
    console.error('Erro ao editar corrida:', err);
    res.status(500).json({ error: 'Erro interno do servidor.' });
  }
};

// GET /api/rides/:rideId/estimate — km, tempo e pedágio pela rota do Google entre os endereços.
// Usado pela calculadora do orçamento (pedidos do WhatsApp chegam só com o texto dos endereços).
export const estimateRide = async (req: Request, res: Response): Promise<void> => {
  try {
    const authReq = req as AuthenticatedRequest;
    const ride = await prisma.ride.findUnique({ where: { id: req.params.rideId as string } });
    if (!ride) { res.status(404).json({ error: 'Corrida não encontrada.' }); return; }
    const driver = await prisma.driver.findUnique({ where: { id: ride.driverId }, select: { userId: true } });
    if (!driver || driver.userId !== authReq.user.id) { res.status(403).json({ error: 'Acesso negado.' }); return; }

    const rota = await routeByAddress(ride.origem, ride.destino);
    if (!rota) { res.status(502).json({ error: 'Não foi possível calcular a rota agora.' }); return; }
    res.json({ distanciaKm: rota.distanceKm, duracaoMin: rota.durationMin, pedagio: rota.tollBRL });
  } catch (err: any) {
    if (isInvalidId(err)) { res.status(400).json({ error: 'ID inválido.' }); return; }
    res.status(500).json({ error: 'Erro interno do servidor.' });
  }
};

// PUT /api/rides/:rideId/confirm — passageiro confirma o orçamento
export const confirmRide = async (req: Request, res: Response): Promise<void> => {
  try {
    const authReq = req as AuthenticatedRequest;

    const ride = await prisma.ride.findUnique({
      where: { id: req.params.rideId as string },
      include: { driver: { select: { userId: true } } },
    });
    if (!ride) { res.status(404).json({ error: 'Corrida não encontrada.' }); return; }

    // Confere se a corrida pertence ao passageiro logado
    if (!ride.passageiroId || ride.passageiroId !== authReq.user.id) {
      res.status(403).json({ error: 'Acesso negado.' }); return;
    }
    if (ride.status !== 'aguardando_confirmacao') {
      res.status(409).json({ error: 'Esta corrida não está aguardando confirmação.' }); return;
    }

    const { driver, ...rideRow } = ride;
    const updated = await rideService.confirmRide(rideRow, driver.userId);
    if (!updated) { res.status(409).json({ error: 'Esta corrida não está aguardando confirmação.' }); return; }

    res.json(serialize(updated));
  } catch {
    res.status(500).json({ error: 'Erro interno do servidor.' });
  }
};
