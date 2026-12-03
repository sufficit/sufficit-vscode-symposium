# Retry após sobrecarga no streaming

O gateway retornava `server_is_overloaded` em um evento SSE da Responses API depois que uma ferramenta concluía. Nessa etapa, o adaptador marcava o erro como indisponível para retry, embora o resultado da ferramenta já estivesse salvo.

O adaptador passou a reconhecer o código de sobrecarga tanto no campo estruturado quanto dentro da mensagem do gateway. A recuperação usa o limite e a espera progressiva já configurados no Symposium. O retry reaproveita a mensagem original e os resultados salvos da sessão. A retomada automática pós-ferramenta é bloqueada quando o usuário para a requisição, já chegou texto da resposta atual ou uma instrução enviada no meio do turno foi incorporada. Nesse último caso, o controlador ainda tem o pedido original como referência para o retry.

- [Classificação do erro e emissão do evento](../../src/adapters/openai/turnStream.ts)
- [Ponto de retomada no executor](../../src/adapters/openai/turnRunner.ts)
- [Testes que exercitam o executor e o controlador](../../src/test/chatControllerRetry.test.ts)

## Validação

- Antes da correção, a regressão com a mensagem da captura falhou porque esperava uma tentativa agendada e recebeu zero.
- Depois da correção, os testes confirmaram que a chamada refeita enviou o mesmo corpo, manteve uma única mensagem de usuário e executou a ferramenta uma única vez. Também cobriram erro permanente, cancelamento, resposta parcial, instrução enviada no meio do turno e preferência de retry pós-ferramenta desabilitada.
- `npm run verify` passou com 1.096 testes, incluindo os guardrails e o build.

A validação da sobrecarga usou respostas SSE simuladas. A entrega integra o código à `main`. A publicação da extensão fica para uma release.
