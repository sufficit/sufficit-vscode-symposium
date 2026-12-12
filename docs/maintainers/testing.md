# Testing — Config UI, Public API e Remote Bridge (offline)

Os testes do painel e da Bridge local podem ser feitos sem uma conta Sufficit. Para testar o modo offline, deixe a URL do hub vazia e o relay desligado. Testes que enviam mensagens exigem um backend disponível.

## 1. Build e instalar

```bash
npm run compile
# empacotar/instalar o .vsix como de costume, depois Reload Window
```

## 2. Tela de configuração

1. Abra a view **Symposium** → botão de engrenagem (**Configuração**) ou
   command palette: `Symposium: Configuration`.
2. Clique **Seed exemplos** (ou rode `Symposium: Seed Example Agents/Skills/Tools`).
   Cria recursos de exemplo em `~/.symposium/repo`.
3. Abas **Agentes/Skills/Tools/Instruções**: listam os recursos. Clique numa linha
   para abrir o arquivo; **✕** exclui; **+ Novo** cria.
4. Aba **Backends**: mostra a disponibilidade dos adaptadores instalados.
5. Aba **Sync**: saúde do hub (`unknown` offline), último sync, pushes pendentes.
6. Editar um arquivo no `repo/` atualiza a lista ao vivo (watcher).

## 3. API pública (in-process)

De outra extensão / console de extension host:

```js
const extension = vscode.extensions.getExtension("sufficit.sufficit-vscode-symposium");
const sym = await extension.activate();
sym.version;                       // versão da API pública
sym.resources.seed();             // cria exemplos
sym.resources.scan();             // lista recursos
const id = sym.sessions.create("claude", { cwd: "/algum/projeto" });
sym.sessions.send(id, "olá");
const off = sym.sessions.follow(id, (m) => console.log(m)); // stream do chat
// off() para parar de seguir
```

## 4. Remote bridge (HTTP + AHP WebSocket)

Ligar nas settings:

```jsonc
"symposium.bridge.enabled": true,
"symposium.bridge.relay": "off",
"symposium.bridge.allowedHosts": ["127.0.0.1"],
"symposium.bridge.pwa": true,
"symposium.bridge.ahp": true,
"symposium.bridge.token": "meu-token",   // vazio gera token efêmero (vai no Output: Symposium)
"symposium.bridge.port": 47600
```

As settings `symposium.bridge.*` são reaplicadas automaticamente. O comando
`Symposium: Restart Remote Bridge` também pode ser usado para recuperação manual.

```bash
TOKEN=meu-token
BASE=http://127.0.0.1:47600

curl -s $BASE/health -H "Authorization: Bearer $TOKEN"
curl -s $BASE/resources -H "Authorization: Bearer $TOKEN"
curl -s -X POST $BASE/resources/seed -H "Authorization: Bearer $TOKEN"
curl -s $BASE/backends -H "Authorization: Bearer $TOKEN"
curl -s $BASE/bridge/diagnostics -H "Authorization: Bearer $TOKEN"

# abra a PWA e informe o mesmo token no login
xdg-open "$BASE/pwa/"
```

Chat remoto usa o WebSocket autenticado `GET /ahp` e os métodos AHP
`initialize`, `reconnect`, `listSessions`, `createSession`, `subscribe` e
`dispatchAction`. Endpoints HTTP auxiliares: `GET /health` ·
`GET/POST /resources` · `POST /resources/seed` ·
`DELETE /resources/:kind/:name` · `GET /backends` · `GET /sync` ·
`GET /bridge/diagnostics`. As antigas rotas HTTP/SSE de sessão devem responder
`404`; token em query string deve responder `401`.

## 5. Renovação do MCP no Codex

Com Node.js 22, execute os testes locais sem usar uma conta real.

```bash
npm run compile:test
node --require ./test/register-vscode-stub.cjs --test out/test/codexMcpRelay.test.js out/test/cliLocalMcpArgs.test.js out/test/identityRevokedRefresh.test.js
```

O Symposium cria um endereço local por execução do Codex. A extensão consulta
o token atual a cada chamada e mantém o login, o emissor e a conversa daquela
execução. Um HTTP 401 permite uma única nova tentativa com outro token do
mesmo login. Erros de conexão e de permissão não repetem a chamada.

Para diagnósticos no processo filho, prefira as ferramentas MCP nativas.
Se um script precisar do transporte HTTP, use o endereço de
`SYMPOSIUM_SUFFICIT_MCP_URL` ou `SYMPOSIUM_SUFFICIT_IDENTITY_MCP_URL` com
`SYMPOSIUM_SUFFICIT_MCP_RELAY_TOKEN` como bearer apenas no loopback.
Nunca grave a credencial nem a envie diretamente aos serviços remotos.
O endereço de memória só existe quando a conversa já tem um ID permanente.
O endereço e a credencial deixam de funcionar ao encerrar o turno.

## Renovação do Genius

```bash
npm run compile:test
node --require ./test/register-vscode-stub.cjs --test out/test/genius*.test.js
```

O Symposium abre um canal local autenticado por comando de execução ou
consulta de modelos. A CLI e o serviço residente atualizados usam
`GENIUS_CLI_TOKEN_BROKER` para buscar o token do mesmo login durante o turno.
O login próprio do Genius tem prioridade. Versões antigas recebem apenas o
benefício do token inicial em `GENIUS_CLI_ACCESS_TOKEN`.

Os testes usam credenciais fictícias e cobrem renovação, troca de conta,
requisições simultâneas e encerramento do canal. O token de renovação fica
no Symposium. Nunca registre as variáveis de autenticação do processo.

## Segurança

- Bridge **off** por padrão. Bind `127.0.0.1`. Token obrigatório (401 sem ele).
- Exposição remota real só atrás de túnel autenticado — não expor a porta crua.
- O diagnóstico autenticado mostra configuração efetiva sem token e a última
  recusa por `allowedHosts`.
