# Política de Privacidade — DriverPro (prova de conceito)

**Projeto acadêmico** do 6º semestre de Análise e Desenvolvimento de Sistemas (FATEC Indaiatuba), Grupo 2. Esta política vale para o app da Meta **Driver_Pro_n8n** e para o atendimento de teste pelo WhatsApp, usados apenas para demonstrar o funcionamento do sistema.

## Quais dados tratamos

Quando você conversa com o número de teste do DriverPro no WhatsApp, tratamos:

- seu **número de telefone** e o **nome do seu perfil** no WhatsApp;
- o conteúdo das mensagens necessárias para a corrida: **origem, destino, data e hora**, e suas respostas ao orçamento (aceitar ou recusar).

Não coletamos documentos, dados de pagamento, localização em tempo real nem conteúdo que não seja necessário para o pedido de corrida.

## Para que usamos

Exclusivamente para registrar o pedido de corrida, calcular a distância, enviar o orçamento do motorista e registrar se você aceitou ou recusou. Os dados não são usados para publicidade nem vendidos.

## Com quem os dados passam

- **Meta (WhatsApp Cloud API):** transporta as mensagens.
- **n8n:** organiza a conversa e repassa os dados à API do DriverPro.
- **API do DriverPro (Render) e banco de dados (Supabase):** guardam o pedido de corrida.
- **Google Maps:** recebe origem e destino apenas para calcular a distância.

## Por quanto tempo

Os dados ficam guardados só durante a prova de conceito. Ao final, os contatos e corridas de teste são apagados, assim como o app da Meta e os fluxos do n8n.

## Exclusão dos seus dados

Você pode pedir a exclusão a qualquer momento abrindo uma *issue* neste repositório (<https://github.com/xPedroTrindade/backend_driverpro/issues>) com o título "Exclusão de dados", informando apenas os **4 últimos dígitos** do telefone usado. Não publique o número completo. Os dados são apagados em até 7 dias.

## Segurança

As chaves de acesso ficam apenas nos servidores (Render e n8n), nunca no aplicativo ou no repositório. A API só aceita chamadas da automação com uma chave de integração dedicada.

*Última atualização: 01/12/2026.*
