import { Router } from 'express';
import { integrationAuth } from '../middlewares/integrationAuth';
import { requestRideWhatsapp, replyRideWhatsapp, replyByTextWhatsapp } from '../controllers/whatsappController';

// Rotas de serviço (n8n). Autenticadas por chave de integração, não por JWT de usuário.
const router = Router();

router.use(integrationAuth);
router.post('/whatsapp/requests', requestRideWhatsapp);
router.post('/whatsapp/rides/:rideId/reply', replyRideWhatsapp);
router.post('/whatsapp/replies', replyByTextWhatsapp);

export default router;
