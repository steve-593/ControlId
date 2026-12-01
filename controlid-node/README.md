# Control iD · Integração web

Interface web e API para cadastrar usuários e exportá-los para equipamentos Control iD (iDFace, iDFace Max, iDFlex,
iDAccess…) pela **Access API**. Sem dependências externas: só Node.js 18.17 ou superior.

- **Empresas**: cadastro com nome e ID manual; cada equipamento pode ser vinculado a uma empresa
- **Equipamentos**: cadastro (IP, usuário, senha, empresa), **login**, **logout**, verificação da sessão, abrir porta,
  filtro por empresa
- **Usuários**: matrícula, nome, horário de acesso, **cartões RFID** (hex ou Wiegand), tags UHF (EPC), QR Codes, PIN e foto
- **Horários**: criação e sincronização, com os padrões **24 horas** e **Sem acesso** já cadastrados
- **Sincronização** de um ou vários usuários com um ou vários equipamentos, deixando o equipamento igual ao cadastro
- **Cartão de outro usuário**: mostra quem é o dono no equipamento (avisar, transferir ou interromper)
- **Consulta no equipamento**: lista usuários e cartões, procura o dono de um cartão, importa para o cadastro, exclui
- **Conversor** de cartão hexadecimal para o número usado pelo equipamento

## Como rodar

```bash
npm start
```

Abra http://127.0.0.1:3000.

| Variável         | Padrão      | Para que serve                                                    |
|------------------|-------------|-------------------------------------------------------------------|
| `PORT`           | `3000`      | porta da interface                                                |
| `HOST`           | `127.0.0.1` | use `0.0.0.0` para acessar de outras máquinas                     |
| `DATA_DIR`       | `./data`    | onde ficam `devices.json`, `companies.json`, `people.json` e `schedules.json` |
| `APP_USER`       | `admin`     | usuário da autenticação básica da interface                       |
| `APP_PASSWORD`   | (vazio)     | senha da interface; **vazio = sem senha**. Defina ao usar `HOST=0.0.0.0` |
| `DEVICE_TIMEOUT` | `15000`     | tempo máximo (ms) de cada requisição ao equipamento               |
| `LOG_LEVEL`      | (vazio)     | `debug` mostra cada chamada feita ao equipamento                  |

> As senhas dos equipamentos ficam em texto puro em `data/devices.json`, porque a API do equipamento precisa delas para
> o login. Proteja essa pasta. Ela está no `.gitignore`.

## Fluxo de uso

1. **Empresas** (opcional): cadastre a empresa com nome e ID. O ID é digitado manualmente (até 32 letras, números,
   ponto, hífen ou sublinhado) e não pode ser alterado depois; o nome pode. Uma empresa só pode ser excluída quando
   não tiver equipamentos vinculados. **Ver equipamentos** abre a lista de equipamentos já filtrada pela empresa.
2. **Equipamentos**: cadastre o equipamento, escolha a empresa (ou deixe **Sem empresa**) e clique em **Login**.
   A lista pode ser filtrada por empresa (inclusive **Sem empresa**) e pesquisada por nome, IP ou empresa. O sistema mantém a sessão aberta até o **Logout**
   (se ela expirar, o login é refeito sozinho na próxima operação). Ao parar o servidor (Ctrl+C), todas as sessões
   são encerradas.
3. **Horários** (opcional): crie os horários além dos padrões.
4. **Usuários**: informe matrícula, nome e horário de acesso (padrão: 24 horas). Em cada cartão, escolha o tipo (Hex ou Wiegand) e digite o número. Embaixo
   aparece o número que será gravado no equipamento.
5. Marque os usuários na lista, marque os equipamentos de destino e clique em **Sincronizar selecionados**. O resultado
   mostra o que foi gravado, o que já estava e quais cartões pertencem a outro usuário (com nome e matrícula do dono).

Com a opção **remover do equipamento credenciais que não estão no cadastro** (padrão), um cartão retirado do cadastro
também é retirado do usuário no equipamento.

## Horários de acesso

Dois horários vêm cadastrados e não podem ser alterados nem excluídos:

| Horário        | Intervalos                                   | Efeito                         |
|----------------|----------------------------------------------|--------------------------------|
| **24 horas**   | 00:00–23:59, todos os dias e feriados 1 a 3  | acesso livre (padrão dos usuários) |
| **Sem acesso** | nenhum                                       | nunca libera                   |

Um horário tem um ou mais intervalos (início, fim, dias da semana e tipos de feriado 1–3). O fim inclui o minuto
inteiro: `18:00` libera até 18:00:59.

**Como fica no equipamento** (documentação: *Cadastrar usuários e suas regras* e *Lista de Objetos*). Cada horário vira
um `time_zones` com seus `time_spans`, e uma regra de acesso de permissão (`access_rules`, `type: 1`) **com o mesmo
nome**, ligada ao horário (`access_rule_time_zones`) e a todas as portas do equipamento (`portal_access_rules`). Ao
sincronizar um usuário, ele recebe a regra do horário dele (`user_access_rules`).

- O **nome** é a chave entre o cadastro e o equipamento. Se o equipamento já tiver um horário ou uma regra com o mesmo
  nome, eles são reaproveitados e os intervalos são substituídos pelos do cadastro.
- Ao trocar o horário de um usuário, a regra anterior sai **somente se for de um horário deste cadastro**. Regras
  criadas no equipamento ou por outro sistema continuam no usuário.
- **Sem acesso** funciona porque a regra não tem nenhum intervalo. Se o usuário tiver outra regra de permissão (direta
  ou por grupo, criada fora deste sistema), essa outra regra ainda libera o acesso.
- Excluir um horário do cadastro não apaga nada do equipamento. Um horário em uso por algum usuário não pode ser
  excluído.
- Os feriados em si (`holidays`) são cadastrados no equipamento. Aqui só se marca se o intervalo vale nos tipos 1, 2 e 3.

## Tipo do cartão RFID

No equipamento, o cartão é gravado como número (`cards.value`, inteiro de 64 bits). O tipo escolhido em cada cartão
define como o número digitado é lido:

| Tipo            | Código    | O que digitar                              | Exemplo       | Grava          |
|-----------------|-----------|--------------------------------------------|---------------|----------------|
| Hex             | `raw`     | hexadecimal                                | `7BB26E`      | 8106606        |
| Hex invertido   | `raw_rev` | hexadecimal, bytes invertidos (UID LSB)    | `6EB27B`      | 8106606        |
| Wiegand 26      | `w26`     | área,código em decimal (área 0–255)        | `123,45678`   | 528281023086   |
| Wiegand 34      | `w34`     | área,código em decimal (área 0–65535)      | `1234,45678`  | 5299989688942  |

No Wiegand o número gravado é `área × 2^32 + código`, que é como os leitores Control iD gravam por padrão. O separador
pode ser vírgula, ponto, barra, ponto e vírgula ou espaço.

**Como descobrir o tipo certo:** aproxime o cartão do equipamento (no cadastro de usuário ele mostra o número lido) e
compare com a pré-visualização que aparece embaixo do campo. Para um hex cujo significado você não conhece, a aba
**Conversor de cartão** mostra todas as leituras possíveis, inclusive os bits Wiegand dentro do hex.

## API REST

Todas as respostas são JSON. Números de cartão vão como string (evita perda de precisão acima de 2^53).

| Método | Rota                                   | Descrição                                                   |
|--------|----------------------------------------|-------------------------------------------------------------|
| GET    | `/api/companies`                       | lista empresas, com `deviceCount`                           |
| POST   | `/api/companies`                       | `{id, name}` (ID manual, único)                             |
| PUT    | `/api/companies/:id`                   | `{name}` (o ID não muda)                                    |
| DELETE | `/api/companies/:id`                   | exclui (409 se houver equipamento vinculado)                |
| GET    | `/api/companies/:id/devices`           | equipamentos da empresa                                     |
| GET    | `/api/devices?companyId=&search=`      | lista equipamentos (sem a senha); `companyId=none` = sem empresa |
| POST   | `/api/devices`                         | `{name, host, login, password, companyId}`                  |
| PUT    | `/api/devices/:id`                     | edita (senha vazia mantém a atual; `companyId: ""` desvincula) |
| DELETE | `/api/devices/:id`                     | exclui do sistema (não mexe no equipamento)                 |
| POST   | `/api/devices/:id/login`               | abre sessão no equipamento                                  |
| POST   | `/api/devices/:id/logout`              | encerra a sessão                                            |
| GET    | `/api/devices/:id/status`              | `loggedIn` e `sessionValid` (consulta o equipamento)        |
| GET    | `/api/devices/:id/users?search=`       | usuários do equipamento com cartões/tags/QR/PIN             |
| DELETE | `/api/devices/:id/users/:userId`       | exclui usuário do equipamento (com credenciais e foto)      |
| GET    | `/api/devices/:id/card-owner?number=&format=` | quem tem o cartão no equipamento                     |
| POST   | `/api/devices/:id/open-door`           | `{door}`                                                    |
| POST   | `/api/devices/:id/import`              | traz os usuários do equipamento para o cadastro local       |
| GET    | `/api/devices/:id/schedules`           | horários existentes no equipamento, com intervalos          |
| GET    | `/api/schedules`                       | horários do cadastro (os padrões têm `builtin: true`)       |
| POST   | `/api/schedules`                       | `{name, spans: [{start:"08:00", end:"18:00", mon:true, …}]}` |
| PUT    | `/api/schedules/:id`                   | altera (padrões não podem ser alterados)                    |
| DELETE | `/api/schedules/:id`                   | exclui do cadastro (não pode estar em uso)                  |
| POST   | `/api/schedules/sync`                  | `{scheduleIds[], deviceIds[]}` envia só os horários         |
| GET    | `/api/people`                          | cadastro local                                              |
| POST   | `/api/people`                          | cria/atualiza pela matrícula (ver corpo abaixo)             |
| PUT    | `/api/people/:matricula`               | atualiza (permite trocar a matrícula)                       |
| DELETE | `/api/people/:matricula`               | exclui do cadastro local                                    |
| POST   | `/api/sync`                            | `{registrations[], deviceIds[], onDuplicate, prune}`        |
| POST   | `/api/unsync`                          | `{registrations[], deviceIds[]}` remove dos equipamentos    |
| GET    | `/api/cards/convert?hex=`              | todas as interpretações de um hex                           |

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
  "face": "<base64 JPG/PNG, opcional; null remove>"
}
```

`onDuplicate` (cartão já de outro usuário no equipamento): `report` (padrão, avisa e continua), `transfer` (tira do
dono atual e grava no usuário) ou `throw` (interrompe aquele usuário).

## Observações dos equipamentos

- **QR Code** só vai para `qrcodes` no modo alfanumérico, e **tag UHF** só para `uhf_tags` no modo estendido. Em
  equipamentos sem esses objetos, a gravação falha e o erro aparece no resultado da sincronização.
- **Abrir porta** usa `{action:"door", parameters:"door=N"}`. iDFlex, iDBlock, iDAccess Pro/Nano e iDFace com SecBox
  usam outros parâmetros (`sec_box`), ajuste em `src/client.js` (`openDoor`) se for o seu caso.
- A documentação não define o formato do erro de cartão duplicado. Em qualquer falha ao gravar uma credencial, o
  sistema consulta o equipamento para saber se o valor já existe e com quem.

## Estrutura

```
public/          interface web (HTML, CSS, JS puro)
server/          servidor HTTP, cadastro de empresas, equipamentos e pessoas, sincronização
src/             biblioteca cliente da Access API (pode ser usada sem a interface)
test/            testes contra um simulador de equipamento (test/mock-device.js)
examples/        uso da biblioteca por script
data/            criado na primeira execução (não versionar)
```

## Biblioteca (uso sem a interface)

```js
import { ControlIdClient, cardInputToValue } from './src/index.js';

const device = new ControlIdClient({ host: '192.168.0.129', login: 'admin', password: 'admin' });
const report = await device.withSession((c) =>   // login antes, logout depois
  c.exportUser({
    user: { registration: '1001', name: 'Maria Souza' },
    cards: [cardInputToValue('123,45678', 'w26').value],
    pin: '4321',
    onDuplicate: 'report',
  }),
);
```

Erros: `ControlIdConnectionError` (rede/timeout), `ControlIdAuthError` (login recusado), `DuplicateCredentialError`
e `DuplicateFaceError` (com `err.owner`), `FaceEnrollError`, `ControlIdError` (demais).

## Testes

```bash
npm test
```

Rodam contra um simulador, sem equipamento real.
