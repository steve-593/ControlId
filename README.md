# Tratativas Control iD

Interface web e API para cadastrar usuários e sincronizá-los com equipamentos de controle de acesso **Control iD**
(iDFace, iDFace Max, iDFlex, iDAccess…) pela **Access API** do equipamento. O foco do projeto é a **tratativa de
erros**: todo problema retornado pelo equipamento aparece com uma explicação do que aconteceu e do que fazer, junto com
a resposta original do módulo para investigação.

- Sem banco de dados e sem dependências externas: só **Node.js 18.17 ou superior**.
- Os dados ficam em arquivos JSON na pasta `controlid-node/data/`.
- Funciona com vários equipamentos ao mesmo tempo.

## Sumário

- [Como rodar](#como-rodar)
- [O que o sistema faz](#o-que-o-sistema-faz)
- [Arquitetura](#arquitetura)
- [Como a sincronização funciona](#como-a-sincronização-funciona)
- [Tratativas de erro](#tratativas-de-erro)
- [Cartões RFID: o que é digitado e o que é gravado](#cartões-rfid-o-que-é-digitado-e-o-que-é-gravado)
- [Horários de acesso](#horários-de-acesso)
- [Matrícula e ID no equipamento](#matrícula-e-id-no-equipamento)
- [API REST](#api-rest)
- [Biblioteca (uso sem a interface)](#biblioteca-uso-sem-a-interface)
- [Testes](#testes)
- [Estrutura do repositório](#estrutura-do-repositório)
- [Limitações conhecidas](#limitações-conhecidas)
- [Autor](#autor)

---

## Como rodar

```bash
npm start      # sobe a interface em http://127.0.0.1:3000
npm test       # roda os testes contra um simulador de equipamento
```

Os comandos funcionam na raiz do repositório ou dentro de `controlid-node/`. Não há `npm install` a fazer.

| Variável         | Padrão      | Para que serve                                                              |
|------------------|-------------|-----------------------------------------------------------------------------|
| `PORT`           | `3000`      | porta da interface                                                          |
| `HOST`           | `127.0.0.1` | use `0.0.0.0` para acessar de outras máquinas da rede                       |
| `DATA_DIR`       | `./data`    | pasta de `devices.json`, `people.json`, `schedules.json` e `settings.json`  |
| `APP_USER`       | `admin`     | usuário da autenticação básica da interface                                 |
| `APP_PASSWORD`   | (vazio)     | senha da interface; **vazio = sem senha**. Defina sempre que usar `HOST=0.0.0.0` |
| `DEVICE_TIMEOUT` | `15000`     | tempo máximo (ms) de cada requisição ao equipamento                         |
| `LOG_LEVEL`      | (vazio)     | `debug` mostra no terminal cada chamada feita ao equipamento                |

Exemplo no PowerShell:

```powershell
$env:HOST="0.0.0.0"; $env:APP_PASSWORD="troque-esta-senha"; npm start
```

> **Segurança.** As senhas dos equipamentos ficam em texto puro em `data/devices.json`, porque a Access API exige a
> senha a cada login. A pasta `data/` está no `.gitignore` e não vai para o repositório. Proteja o acesso a ela.

> **Depois de atualizar o código**, reinicie o servidor (Ctrl+C e `npm start`) e recarregue a página com Ctrl+F5.
> A página é lida do disco a cada acesso, mas a API só muda quando o servidor é reiniciado; com versões diferentes,
> a tela pode deixar de carregar dados.

---

## O que o sistema faz

A interface tem sete abas:

| Aba | O que faz |
|-----|-----------|
| **Equipamentos** | Cadastro (nome, IP/URL, usuário, senha), **login**, **logout**, verificação da sessão e abertura de porta. |
| **Usuários** | Cadastro local: matrícula, nome, horário de acesso, **cartões RFID** (Hex ou Wiegand), tags UHF, QR Codes, PIN e foto. Seleção de usuários e equipamentos para **sincronizar** ou **remover dos equipamentos**. |
| **Horários** | Criação de horários de acesso (intervalos por dia da semana e feriados) e envio aos equipamentos. **24 horas** e **Sem acesso** já vêm cadastrados. **Consulta** dos horários gravados em um equipamento, comparando com o cadastro. |
| **Consulta no equipamento** | Lista os usuários que estão no equipamento, com cartões, tags, QR e PIN; procura o dono de um cartão; importa usuários para o cadastro; exclui usuários do equipamento. |
| **Conversor de cartão** | Mostra todas as leituras possíveis de um número hexadecimal (Hex, Hex invertido, Wiegand 26/34). |
| **Eventos** | Define remotamente o servidor que recebe os eventos e os logs de acesso (monitor da Access API, seção `monitor` de `set_configuration.fcgi`): servidor, porta, caminho, tempo limite, sinal de vida, envio da foto do acesso e ID do evento. Aplica em vários equipamentos de uma vez, consulta o que está gravado em cada um e lista as rotas que o equipamento chama (`<caminho>/dao` com os logs de acesso, `door`, `catra_event`, `operation_mode`...). **Desativar envio** apaga o servidor. O painel **Logs ao vivo** exibe o que os equipamentos enviarem para o receptor desta aplicação, como chegou: hora, IP de origem, rota e conteúdo JSON. A porta em que o receptor escuta é escolhida ali mesmo (*Por qual porta deseja ouvir os eventos?*), o que permite redirecionamento de porta ou NAT. Tem pausa e limpeza. |
| **Sistema** | Consulta as informações do equipamento: versão do firmware, número de série, device ID, rede (MAC, IP, máscara, gateway, DNS, porta, HTTPS), modo online, tempo ligado, relógio, licença, uso de armazenamento e RAM e quantidade de cadastros (usuários, cartões, horários...). Campos extras do modelo aparecem em *Outras informações*, e a resposta completa fica disponível em JSON. |

### Fluxo de uso

1. **Equipamentos:** cadastre o equipamento e clique em **Login**. A sessão fica aberta até o **Logout**. Se ela
   expirar, o login é refeito sozinho na próxima operação. Ao parar o servidor (Ctrl+C), todas as sessões são
   encerradas.
2. **Horários** (opcional): crie os horários além dos padrões.
3. **Usuários:** informe matrícula, nome e horário (padrão: 24 horas). Em cada cartão, escolha o tipo e digite o
   número; embaixo aparece o número que será gravado no equipamento.
4. Marque os usuários, marque os equipamentos de destino e clique em **Sincronizar selecionados**. O resultado mostra,
   por usuário e equipamento, o que foi gravado, o que já estava, o que foi removido e qualquer problema, com a
   tratativa.

O cadastro local não aceita duas pessoas com a mesma matrícula, nem o mesmo cartão, tag UHF, QR Code ou PIN em duas
pessoas.

---

## Arquitetura

```mermaid
flowchart LR
    subgraph Navegador
        UI["Interface<br/>public/"]
    end
    subgraph Servidor["Servidor Node.js (server/)"]
        API["API REST<br/>app.js · http.js"]
        SVC["Serviços<br/>devices.js · people.js · schedules.js"]
        STORE[("data/*.json<br/>store.js")]
    end
    subgraph Biblioteca["Biblioteca (src/)"]
        CLIENT["ControlIdClient<br/>client.js"]
        EXPLAIN["Tratativas<br/>explain.js"]
    end
    EQ["Equipamentos<br/>Control iD"]

    UI -->|"HTTP / JSON"| API
    API --> SVC
    SVC --> STORE
    SVC --> CLIENT
    CLIENT -->|"Access API (*.fcgi)"| EQ
    CLIENT -.->|erros| EXPLAIN
    SVC -.->|erros| EXPLAIN
    API -.->|erros| EXPLAIN
```

| Camada | Pasta | Responsabilidade |
|--------|-------|------------------|
| Interface | `controlid-node/public/` | HTML, CSS e JavaScript puro. Fala só com a API REST. |
| Servidor | `controlid-node/server/` | API REST, cadastro local (equipamentos, pessoas, horários), regras de sincronização. |
| Persistência | `controlid-node/server/store.js` | Arquivos JSON. Grava num arquivo temporário e renomeia, para não corromper em queda de energia; as gravações são enfileiradas. |
| Biblioteca | `controlid-node/src/` | Cliente da Access API (sessão, CRUD de objetos, credenciais, foto), conversão de cartões e tradução de erros. Pode ser usada sem a interface. |

### Sessão com o equipamento

- O cliente faz login (`login.fcgi`) na primeira chamada e guarda a sessão.
- Se o equipamento responder que a sessão é inválida (HTTP 401 ou mensagem de sessão), o cliente refaz o login e
  repete a chamada **uma vez**.
- Logins simultâneos no mesmo equipamento compartilham a mesma tentativa.
- Números de 64 bits (cartões, IDs) são tratados sem perda de precisão, inclusive acima de 2^53.

---

## Como a sincronização funciona

A sincronização deixa o usuário no equipamento **igual ao cadastro local**. Os equipamentos são processados em
paralelo; dentro de cada equipamento, os usuários vão um por vez.

```mermaid
flowchart TD
    A([Sincronizar usuário no equipamento]) --> B["Usuário<br/>procura pela matrícula:<br/>cria ou atualiza o nome"]
    B --> C["Credenciais<br/>grava cartões, tags UHF,<br/>QR Codes e PIN"]
    C --> D{"Falhou ao gravar<br/>uma credencial?"}
    D -->|"não"| F
    D -->|"sim"| E["Consulta no equipamento<br/>quem tem esse valor"]
    E --> E1{Resultado}
    E1 -->|"ninguém"| X["Erro original<br/>(com tratativa)"]
    E1 -->|"o próprio usuário"| E2[já estava]
    E1 -->|"outro usuário"| E3{"Opção escolhida"}
    E3 -->|"Avisar e continuar"| E4["JÁ PERTENCE A OUTRO<br/>nome, matrícula e ID do dono"]
    E3 -->|"Transferir"| E5["Tira do dono atual<br/>e grava neste usuário"]
    E3 -->|"Interromper"| X
    E2 --> F
    E4 --> F
    E5 --> F
    F["Foto<br/>user_set_image, recusa<br/>rosto de outro usuário"] --> G{"Remover credenciais<br/>fora do cadastro?"}
    G -->|"sim"| H["Apaga do equipamento<br/>o que não está no cadastro"]
    G -->|"não"| I
    H --> I["Horário<br/>envia o horário (1x por equipamento)<br/>e vincula a regra ao usuário"]
    I --> J([Resultado])
    X --> J
```

Detalhes de cada etapa:

| Etapa | O que acontece |
|-------|----------------|
| **Usuário** | Procura pela matrícula (`users.registration`). Se não existe, cria; se existe, atualiza o nome quando mudou. |
| **Credenciais** | Cada cartão, tag UHF, QR Code e PIN é gravado separadamente. O PIN é um por usuário: se já existe, é atualizado. |
| **Duplicidade** | A documentação da Control iD não define o formato do erro de valor duplicado. Por isso, em **qualquer** falha ao gravar uma credencial, o sistema consulta o equipamento para saber se o valor já existe e com quem, em vez de interpretar o texto do erro. |
| **Foto** | Enviada com verificação de rosto duplicado. Se o rosto já pertence a outro usuário, o resultado traz o dono. |
| **Remoção** | Com **remover do equipamento credenciais que não estão no cadastro** (padrão), um cartão retirado do cadastro também é retirado do usuário no equipamento. |
| **Horário** | O horário do usuário é enviado ao equipamento uma vez por sincronização e o usuário recebe a regra de acesso correspondente. Ver [Horários de acesso](#horários-de-acesso). |
| **Registro** | Cada sincronização fica no histórico do usuário (etiqueta por equipamento: verde = ok, amarela = alterado depois da última sincronização, vermelha = problema). Passando o mouse aparece a mensagem e o detalhe técnico. |

**Remover dos equipamentos** apaga o usuário do equipamento com credenciais e foto. Excluir um usuário do cadastro
local não mexe no equipamento.

**Importar para o cadastro** (aba Consulta no equipamento) traz os usuários do equipamento com cartões (como Hex),
tags, QR e PIN. Usuários **sem matrícula** no equipamento são ignorados, porque a matrícula é a chave do cadastro.

---

## Tratativas de erro

Todo erro, em qualquer tela, aparece em duas partes:

1. **Mensagem da tratativa:** o que aconteceu e o que fazer.
2. **Detalhe técnico (resposta do módulo):** recolhível, com o endpoint, o status HTTP, o código e o corpo da resposta
   original do equipamento, para investigação.

Quando o erro **não tem tratativa específica**, a mensagem diz isso e traz o erro do módulo como veio. Nada é
escondido.

```mermaid
flowchart LR
    E[Erro] --> T{"Existe regra em<br/>src/explain.js?"}
    T -->|"sim"| K["Mensagem da tratativa<br/>+ detalhe técnico"]
    T -->|"não"| U["'sem tratativa específica'<br/>+ erro original do módulo<br/>+ detalhe técnico"]
```

Os avisos de erro ficam na tela por até 20 segundos e fecham com um clique. Na API, as respostas de erro trazem os campos
`error` (mensagem), `detail` (resposta do módulo) e `known` (`true` quando há tratativa).

### Tratativas com ação automática

| Erro do equipamento | O que o sistema faz |
|---------------------|---------------------|
| **Sessão inválida** (HTTP 401 ou mensagem de sessão) | Refaz o login e repete a chamada uma vez. |
| **Cartão, tag UHF, QR Code ou PIN de outro usuário** | Consulta o dono no equipamento e mostra **nome, matrícula e ID**. Conforme a opção escolhida: avisa e continua, transfere para o usuário sincronizado ou interrompe aquele usuário. |
| **`constraint failed: foreign key constraint failed`** | Na sincronização de usuários: lê os horários que existem no equipamento, reenvia os do cadastro que estão lá e o horário do usuário (horário, intervalos, regra de acesso e vínculo com as portas) e sincroniza o usuário de novo, **uma única vez**. O resultado mostra os horários reenviados e se a nova tentativa deu certo. |

Exemplo de resultado com a tratativa de *foreign key*:

```
Maria Souza → iDFace portaria: usuário atualizado (id 4821)
Erro de foreign key no equipamento (constraint failed: foreign key constraint failed).
Tratativa: horários do equipamento e do usuário ressincronizados e usuário sincronizado de novo.
Nova tentativa concluída.
  • 24 horas: ressincronizado
Cartão 201,4321 (Wiegand 26) – 863288430817: já estava
horário 24 horas: aplicado
```

### Tratativas com mensagem orientativa

| Grupo | Erros reconhecidos |
|-------|--------------------|
| **Conexão** | sem resposta no tempo limite · conexão recusada (porta errada ou interface web desligada) · endereço não encontrado (DNS) · rede inacessível · conexão interrompida · certificado HTTPS · porta inválida ou bloqueada · endereço inválido |
| **Login e sessão** | usuário ou senha incorretos · login sem sessão na resposta · sessão expirada sem renovação · operação sem autorização |
| **Duplicidade** | credencial de outro usuário · rosto já cadastrado para outro usuário · matrícula repetida · registro duplicado |
| **Foto recusada** | sem rosto · mais de um rosto · desfocada · rosto pequeno ou distante · perto demais ou cortado · fora do centro · inclinada · iluminação · rosto coberto · qualidade baixa · formato inválido · tamanho/resolução |
| **Equipamento** | vínculo com registro inexistente (*foreign key*) · campo obrigatório ausente · recurso ou campo não suportado pelo modelo/firmware · função inexistente (HTTP 404) · equipamento ocupado · memória cheia · sem permissão |
| **Sistema** | erros de validação do cadastro (cartão inválido, foto maior que 2 MB etc.) · erro interno, com a mensagem original |

### Situação de homologação

As tratativas foram verificadas contra o **simulador** (`test/mock-device.js`), não contra um equipamento real. Os
textos de erro do simulador foram escritos a partir da documentação e de suposições. No equipamento real, um erro com
texto diferente do esperado cai em "sem tratativa específica", com o erro original, até que a regra seja ajustada.

| Situação | Tratativas |
|----------|------------|
| Verificada de ponta a ponta no simulador | conexão recusada (erro de rede real do sistema operacional) · usuário/senha incorretos · credencial de outro usuário (avisar, transferir, interromper; quatro formatos de erro) · dono sem matrícula · PIN de outro usuário · rosto já cadastrado · *foreign key* com nova tentativa |
| Verificada só com erros montados nos testes | tempo limite · matrícula repetida · função inexistente (404) · foto sem rosto · erro sem tratativa · erro interno |
| Ainda não testada | demais regras de rede, sessão, foto e equipamento |
| Confirmada no equipamento real | dono de cartão sem matrícula (somente leitura) |

### Como criar uma tratativa nova

As regras ficam em [`controlid-node/src/explain.js`](controlid-node/src/explain.js), em listas de pares
*expressão regular → mensagem*:

- `CONNECTION_RULES`: falhas de rede.
- `FACE_RULES`: recusas de foto.
- `DEVICE_RULES`: erros devolvidos pela API do equipamento.

Copie o texto exato do **Detalhe técnico**, acrescente a regra na lista certa (a primeira que casar vale) e crie um teste
em `test/web.test.js`. Tratativas com ação automática, como a de *foreign key*, ficam em `server/people.js`.

---

## Cartões RFID: o que é digitado e o que é gravado

No equipamento o cartão é gravado como um número inteiro de 64 bits (`cards.value`). O tipo escolhido em cada cartão
define como o número digitado é convertido:

| Tipo          | Código    | O que digitar                            | Exemplo      | Gravado no equipamento |
|---------------|-----------|------------------------------------------|--------------|------------------------|
| Hex           | `raw`     | hexadecimal                              | `7BB26E`     | 8106606                |
| Hex invertido | `raw_rev` | hexadecimal com bytes invertidos (UID LSB) | `6EB27B`   | 8106606                |
| Wiegand 26    | `w26`     | área,código em decimal (área 0–255)      | `123,45678`  | 528281023086           |
| Wiegand 34    | `w34`     | área,código em decimal (área 0–65535)    | `1234,45678` | 5299989688942          |

No Wiegand, o número gravado é **área × 2³² + código** (2³² = 4.294.967.296), que é como os leitores Control iD gravam
por padrão. Exemplo: `201,4321` → 201 × 4.294.967.296 + 4321 = **863288430817**. O separador pode ser vírgula, ponto,
barra, ponto e vírgula ou espaço.

No resultado da sincronização, cada cartão aparece das duas formas, para o técnico reconhecer:

```
Cartão 201,4321 (Wiegand 26) – 863288430817: gravado
Cartão 1A2B3C (Hex) – 1715004: gravado
Cartão hex 7BB26E / área,código 0,8106606 – 8106606: removido   ← fora do cadastro, tipo desconhecido
```

**Como descobrir o tipo certo:** aproxime o cartão do equipamento (no cadastro de usuário ele mostra o número lido) e
compare com a pré-visualização que aparece embaixo do campo. Para um hex de significado desconhecido, use a aba
**Conversor de cartão**.

---

## Horários de acesso

Dois horários vêm cadastrados e não podem ser alterados nem excluídos:

| Horário        | Intervalos                                  | Efeito                              |
|----------------|---------------------------------------------|-------------------------------------|
| **24 horas**   | 00:00–23:59, todos os dias e feriados 1 a 3 | acesso livre (padrão dos usuários)  |
| **Sem acesso** | nenhum                                      | nunca libera                        |

Um horário tem um ou mais intervalos (início, fim, dias da semana e tipos de feriado 1–3). O fim inclui o minuto
inteiro: `18:00` libera até 18:00:59.

**Como fica no equipamento.** Cada horário vira:

```mermaid
flowchart LR
    U[users] --- UAR[user_access_rules] --- AR["access_rules<br/>(tipo 1, mesmo nome)"]
    AR --- ARTZ[access_rule_time_zones] --- TZ["time_zones<br/>(mesmo nome)"] --- TS["time_spans<br/>(intervalos)"]
    AR --- PAR[portal_access_rules] --- P["portals<br/>(todas as portas)"]
```

- O **nome** é a chave entre o cadastro e o equipamento. Se o equipamento já tiver um horário ou regra com o mesmo
  nome, eles são reaproveitados e os intervalos são substituídos pelos do cadastro.
- Ao trocar o horário de um usuário, a regra anterior sai **somente se for de um horário deste cadastro**. Regras
  criadas no equipamento ou por outro sistema continuam no usuário.
- **Sem acesso** funciona porque a regra não tem intervalo. Se o usuário tiver outra regra de permissão criada fora
  deste sistema, ela ainda libera o acesso.
- Excluir um horário do cadastro não apaga nada do equipamento. Um horário em uso não pode ser excluído.
- **Horários no equipamento** (aba Horários): escolha o equipamento e clique em **Consultar** para ver os horários
  gravados nele, com intervalos, regras de acesso e número de usuários. A coluna *Cadastro* indica se o horário é
  igual ao do cadastro, tem intervalos diferentes (sincronize para corrigir) ou só existe no equipamento.
  Os que estão só no equipamento podem ser trazidos para o cadastro com **Importar horário** (um) ou
  **Importar os que estão só no equipamento** (todos). Intervalos sem dia marcado são descartados; um horário sem
  intervalos é importado assim mesmo e bloqueia sempre.
- Os feriados em si (`holidays`) são cadastrados no equipamento; aqui só se marca se o intervalo vale nos tipos 1–3.

---

## Matrícula e ID no equipamento

São dois campos diferentes no usuário do equipamento:

| Campo | Para que serve | Sempre existe? |
|-------|----------------|----------------|
| **ID** (`id`) | Identificador interno. Cartões, foto, PIN e regras de acesso se ligam ao usuário por ele. | **Sim.** |
| **Matrícula** (`registration`) | Texto livre com o código da pessoa (crachá, RH). | **Não.** É opcional. |

Este sistema sempre grava a matrícula, porque ela é a chave do cadastro. Usuários criados por outros sistemas podem
ter a matrícula vazia. Nesse caso, as mensagens mostram o dono como
`Fulano (sem matrícula no equipamento, ID 12345678 no equipamento)`; o ID permite localizar a pessoa.

---

## API REST

Todas as respostas são JSON. Números de cartão e IDs do equipamento vão como **string**, para não perder precisão acima
de 2^53. Com `APP_PASSWORD` definida, todas as rotas exigem autenticação básica.

**Respostas de erro:**

```json
{
  "error": "O equipamento recusou a conexão. O IP responde, mas a porta está errada ou a interface web do equipamento está desativada.",
  "detail": "Sem comunicação com http://192.168.0.129 (login.fcgi): ECONNREFUSED connect ECONNREFUSED 192.168.0.129:80",
  "known": true,
  "kind": "connection"
}
```

| Status | Quando |
|--------|--------|
| 400 | dado inválido no pedido (cadastro, cartão, horário) |
| 401 | login recusado pelo equipamento |
| 404 | equipamento, usuário, horário ou rota não encontrado |
| 409 | conflito: matrícula ou credencial já cadastrada, credencial ou rosto de outro usuário, horário em uso |
| 502 | falha de comunicação ou erro devolvido pelo equipamento |
| 500 | erro interno do sistema |

**Rotas:**

| Método | Rota | Descrição |
|--------|------|-----------|
| GET    | `/api/config` | formatos de cartão, opções de duplicidade, dias e horário padrão |
| GET    | `/api/cards/convert?hex=` | todas as interpretações de um hex |
| GET    | `/api/devices` | lista equipamentos (sem a senha) |
| POST   | `/api/devices` | `{name, host, login, password}` |
| PUT    | `/api/devices/:id` | edita (senha vazia mantém a atual) |
| DELETE | `/api/devices/:id` | exclui do sistema (não mexe no equipamento) |
| POST   | `/api/devices/:id/login` | abre sessão no equipamento |
| POST   | `/api/devices/:id/logout` | encerra a sessão |
| GET    | `/api/devices/:id/status` | `loggedIn` e `sessionValid` (consulta o equipamento) |
| GET    | `/api/devices/:id/users?search=` | usuários do equipamento com cartões, tags, QR e PIN |
| DELETE | `/api/devices/:id/users/:userId` | exclui usuário do equipamento (com credenciais e foto) |
| GET    | `/api/devices/:id/card-owner?number=&format=` | dono do cartão no equipamento |
| POST   | `/api/devices/:id/open-door` | `{door}` |
| POST   | `/api/devices/:id/import` | traz os usuários do equipamento para o cadastro |
| GET    | `/api/devices/:id/system` | `{info, counts, serverTime}`: `info` é a resposta de `system_information.fcgi` (firmware, serial, device ID, rede, memória...); `counts` é a quantidade de registros por objeto (`null` se o modelo não tiver o objeto) |
| GET    | `/api/devices/:id/monitor` | `{monitor, url}`: seção `monitor` de `get_configuration.fcgi` (servidor de eventos) e o endereço base que o equipamento chama (`null` sem servidor) |
| POST   | `/api/monitor` | `{deviceIds[], hostname, port, path, requestTimeout, aliveInterval, enablePhotoUpload, informAccessEventId}` grava o servidor de eventos; `hostname` aceita uma URL inteira; opcionais vazios mantêm o valor do equipamento; `{deviceIds[], disable: true}` apaga o servidor. Devolve `values`, `warnings[]` e `results[]` por equipamento |
| GET    | `/api/events` | `{events[]}`: últimos 500 logs recebidos (em memória), cada um `{id, receivedAt, source, event, body}` |
| GET    | `/api/events/stream` | Server-Sent Events: manda os logs guardados e depois cada log novo |
| DELETE | `/api/events` | limpa os logs recebidos |
| GET    | `/api/events/listener` | `{port, listening, listeningPort, path, error}`: porta escolhida para o receptor e se ele está escutando |
| PUT    | `/api/events/listener` | `{port}` passa a escutar nessa porta e salva a escolha em `settings.json`; `port` vazio para de escutar. `409` se a porta estiver em uso |

O **receptor de logs** é um servidor à parte, na porta escolhida na aba Eventos, em todas as interfaces de rede. Sem
porta escolhida, nada fica escutando. A escolha fica em `settings.json` e vale de novo quando a aplicação reinicia.
Ele aceita uma única rota, `POST /api/notifications/<evento>` (JSON de até 1 MB), e responde `404` a qualquer outra.
O conteúdo não é processado nem executado: só é guardado em memória e exibido na tela. No equipamento, configure o
servidor de eventos com o IP deste computador (ou o do redirecionamento/NAT), a porta e o caminho `api/notifications`.
| GET    | `/api/devices/:id/schedules` | horários existentes no equipamento |
| GET    | `/api/devices/:id/schedules/consult` | horários do equipamento com regras de acesso, nº de usuários e comparação com o cadastro (`local.status`: `igual`/`diferente`, `null` = só no equipamento); `missing[]` = do cadastro e ausentes no equipamento |
| POST   | `/api/devices/:id/schedules/import` | `{zoneIds[]}` importa para o cadastro horários que estão só no equipamento (vazio = todos); devolve `imported[]` e `skipped[]` |
| GET    | `/api/schedules` | horários do cadastro (padrões com `builtin: true`) |
| POST   | `/api/schedules` | `{name, spans: [{start: "08:00", end: "18:00", mon: true, …}]}` |
| PUT    | `/api/schedules/:id` | altera (padrões não podem ser alterados) |
| DELETE | `/api/schedules/:id` | exclui do cadastro (não pode estar em uso) |
| POST   | `/api/schedules/sync` | `{scheduleIds[], deviceIds[]}` envia só os horários |
| GET    | `/api/people` | cadastro local |
| POST   | `/api/people` | cria um usuário (corpo abaixo) |
| PUT    | `/api/people/:matricula` | atualiza (permite trocar a matrícula) |
| DELETE | `/api/people/:matricula` | exclui do cadastro local |
| POST   | `/api/sync` | `{registrations[], deviceIds[], onDuplicate, prune}` |
| POST   | `/api/unsync` | `{registrations[], deviceIds[]}` remove dos equipamentos |

Corpo de `/api/people`:

```json
{
  "registration": "1001",
  "name": "Maria Souza",
  "scheduleId": "24h",
  "cards": [{ "number": "123,45678", "format": "w26" }, { "number": "04A2B3C4", "format": "raw" }],
  "uhfTags": ["E2000017221101441890ABCD"],
  "qrcodes": ["ABC123"],
  "pin": "4321",
  "face": "<base64 JPG/PNG menor que 2 MB, opcional; null remove>"
}
```

`onDuplicate` (credencial já de outro usuário no equipamento): `report` (padrão: avisa e continua), `transfer` (tira do
dono atual e grava no usuário) ou `throw` (interrompe aquele usuário). `prune` (padrão `true`) remove do equipamento as
credenciais que não estão no cadastro.

Cada item de `results` em `/api/sync` traz `deviceId`, `registration`, `ok` e:

- `report`: o que foi feito (`credentials[]` com `status`, `display` e `value`; `removed[]`; `face`; `schedule`;
  `duplicates[]` com `owner`);
- ou `error`, `detail` e `known`, quando o usuário não pôde ser sincronizado;
- `recovery`, quando a tratativa de *foreign key* foi aplicada (`schedules[]`, `retryOk`, `foreignKeyAgain`).

---

## Biblioteca (uso sem a interface)

```js
import { ControlIdClient, cardInputToValue, explainError } from './controlid-node/src/index.js';

const device = new ControlIdClient({ host: '192.168.0.129', login: 'admin', password: 'admin' });
try {
  const report = await device.withSession((c) =>   // login antes, logout depois
    c.exportUser({
      user: { registration: '1001', name: 'Maria Souza' },
      cards: [cardInputToValue('123,45678', 'w26').value],
      pin: '4321',
      onDuplicate: 'report',
    }),
  );
  console.log(report);
} catch (err) {
  const { message, detail, known } = explainError(err);
  console.error(message, detail);
}
```

| Erro | Quando |
|------|--------|
| `ControlIdConnectionError` | rede, timeout, equipamento inacessível |
| `ControlIdAuthError` | login recusado |
| `DuplicateCredentialError` | credencial de outro usuário (`err.owner`) |
| `DuplicateFaceError` | rosto de outro usuário (`err.owner`) |
| `FaceEnrollError` | foto recusada (`err.errors`) |
| `ControlIdError` | demais erros do equipamento (`status`, `code`, `body`, `endpoint`) |

Outro exemplo em [`controlid-node/examples/exportar-usuario.js`](controlid-node/examples/exportar-usuario.js)
(`npm run example`).

---

## Testes

```bash
npm test
```

Os testes rodam contra um **simulador de equipamento** ([`controlid-node/test/mock-device.js`](controlid-node/test/mock-device.js)),
sem hardware, numa pasta de dados temporária, sem tocar em `data/`. O simulador implementa login e sessão, CRUD de
objetos com unicidade de valores e chaves estrangeiras, foto com detecção de rosto duplicado, formatos diferentes de
erro de duplicidade e falhas programadas (`state.failNext`) para testar as tratativas.

| Arquivo | Cobre |
|---------|-------|
| `test/client.test.js` | biblioteca: sessão, renovação de login, duplicidade, transferência, PIN, foto, precisão de 64 bits, Wiegand |
| `test/web.test.js` | API e servidor: cadastros, sincronização, remoção, importação, horários, tratativas de erro, *foreign key*, exibição de cartões |

---

## Estrutura do repositório

```
.
├── README.md                    esta documentação
├── package.json                 atalhos: npm start / npm test / npm run example
└── controlid-node/
    ├── public/                  interface web (index.html, app.js, style.css)
    ├── server/
    │   ├── index.js             inicialização, variáveis de ambiente, encerramento das sessões
    │   ├── app.js               rotas da API REST
    │   ├── http.js              roteador, JSON, arquivos estáticos, autenticação, resposta de erro
    │   ├── store.js             persistência em JSON
    │   ├── devices.js           cadastro de equipamentos e sessões
    │   ├── people.js            cadastro de usuários, sincronização, importação, tratativa de foreign key
    │   ├── schedules.js         horários e envio ao equipamento
    │   ├── monitor.js           servidor de eventos e logs do equipamento (aba Eventos)
    │   ├── events.js            receptor de logs e exibição ao vivo (aba Eventos)
    │   └── system.js            informações do sistema do equipamento (aba Sistema)
    ├── src/
    │   ├── client.js            cliente da Access API
    │   ├── explain.js           tratativas de erro
    │   ├── errors.js            classes de erro
    │   ├── card.js · wiegand.js conversão de cartões
    │   ├── json.js              JSON com inteiros de 64 bits
    │   └── index.js             exportações da biblioteca
    ├── test/                    testes e simulador
    ├── examples/                uso da biblioteca por script
    └── data/                    criada na primeira execução (fora do Git)
```

---

## Limitações conhecidas

- **Homologação:** as tratativas ainda não foram verificadas contra um equipamento real. Ver
  [Situação de homologação](#situação-de-homologação).
- **QR Code** só é gravado em `qrcodes` com o equipamento no modo alfanumérico, e **tag UHF** só em `uhf_tags` no modo
  estendido. Em equipamentos sem esses objetos, a gravação falha e o erro aparece no resultado.
- **Abrir porta** usa `{action: "door", parameters: "door=N"}`. iDFlex, iDBlock, iDAccess Pro/Nano e iDFace com SecBox
  usam outros parâmetros (`sec_box`); ajuste `openDoor` em `src/client.js` se for o caso.
- **Eventos:** a documentação do monitor monta o endereço como `http://hostname:porta/caminho` e não cita HTTPS. Uma URL
  `https://` é aceita (com aviso), mas o equipamento pode chamar em HTTP. A documentação também não descreve uma chave
  liga/desliga: **Desativar envio** grava o `hostname` vazio. A aplicação só configura o equipamento; o servidor que
  recebe os POSTs pode ser esta aplicação (painel **Logs ao vivo**) ou outro sistema.
- **Logs ao vivo:** os logs ficam só na memória (os últimos 500) e somem quando o servidor reinicia. O receptor não tem
  senha, porque o equipamento não envia usuário e senha: qualquer máquina que alcance a porta escolhida pode enviar um log,
  que só aparece na tela. O Windows pode pedir para liberar a porta no firewall na primeira vez.
- A tratativa automática de *foreign key* vale para a sincronização de usuários. Na sincronização só de horários, o
  erro aparece com a mensagem, sem nova tentativa.
- A interface não tem controle de usuários próprio além da autenticação básica opcional (`APP_USER`/`APP_PASSWORD`).

## Autor

Criado e mantido por **Igor Nascimento** ([@steve-593](https://github.com/steve-593)).

Este é um projeto independente, sem vínculo com a Control iD. Ele nasceu para ser uma ferramenta auxiliar no dia a dia
com os equipamentos, útil tanto para técnicos quanto para quem não é técnico.

## Licença

[MIT](LICENSE) © 2026 Igor Nascimento. O uso, a cópia e a modificação são livres, desde que o aviso de copyright e a
licença sejam mantidos em todas as cópias.
