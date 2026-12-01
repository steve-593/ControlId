# Control iD · Integração web

Interface web e API para cadastrar usuários e exportá-los para equipamentos Control iD (iDFace, iDFace Max, iDFlex,
iDAccess…) pela **Access API**. Sem dependências externas: só Node.js 18.17 ou superior.

- **Equipamentos**: cadastro (IP, usuário, senha), **login**, **logout**, verificação da sessão, abrir porta
- **Usuários**: matrícula, nome, **cartões RFID em hexadecimal**, tags UHF (EPC), QR Codes, PIN e foto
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
| `DATA_DIR`       | `./data`    | onde ficam `devices.json` e `people.json`                         |
| `APP_USER`       | `admin`     | usuário da autenticação básica da interface                       |
| `APP_PASSWORD`   | (vazio)     | senha da interface; **vazio = sem senha**. Defina ao usar `HOST=0.0.0.0` |
| `DEVICE_TIMEOUT` | `15000`     | tempo máximo (ms) de cada requisição ao equipamento               |
| `LOG_LEVEL`      | (vazio)     | `debug` mostra cada chamada feita ao equipamento                  |

> As senhas dos equipamentos ficam em texto puro em `data/devices.json`, porque a API do equipamento precisa delas para
> o login. Proteja essa pasta. Ela está no `.gitignore`.

## Fluxo de uso

1. **Equipamentos**: cadastre o equipamento e clique em **Login**. O sistema mantém a sessão aberta até o **Logout**
   (se ela expirar, o login é refeito sozinho na próxima operação). Ao parar o servidor (Ctrl+C), todas as sessões
   são encerradas.
2. **Usuários**: informe matrícula e nome. Em cada cartão, escolha o tipo (Hex ou Wiegand) e digite o número. Embaixo
   aparece o número que será gravado no equipamento.
3. Marque os usuários na lista, marque os equipamentos de destino e clique em **Sincronizar selecionados**. O resultado
   mostra o que foi gravado, o que já estava e quais cartões pertencem a outro usuário (com nome e matrícula do dono).

Com a opção **remover do equipamento credenciais que não estão no cadastro** (padrão), um cartão retirado do cadastro
também é retirado do usuário no equipamento.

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
| GET    | `/api/devices`                         | lista equipamentos (sem a senha)                            |
| POST   | `/api/devices`                         | `{name, host, login, password}`                             |
| PUT    | `/api/devices/:id`                     | edita (senha vazia mantém a atual)                          |
| DELETE | `/api/devices/:id`                     | exclui do sistema (não mexe no equipamento)                 |
| POST   | `/api/devices/:id/login`               | abre sessão no equipamento                                  |
| POST   | `/api/devices/:id/logout`              | encerra a sessão                                            |
| GET    | `/api/devices/:id/status`              | `loggedIn` e `sessionValid` (consulta o equipamento)        |
| GET    | `/api/devices/:id/users?search=`       | usuários do equipamento com cartões/tags/QR/PIN             |
| DELETE | `/api/devices/:id/users/:userId`       | exclui usuário do equipamento (com credenciais e foto)      |
| GET    | `/api/devices/:id/card-owner?number=&format=` | quem tem o cartão no equipamento                     |
| POST   | `/api/devices/:id/open-door`           | `{door}`                                                    |
| POST   | `/api/devices/:id/import`              | traz os usuários do equipamento para o cadastro local       |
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
server/          servidor HTTP, cadastro de equipamentos e pessoas, sincronização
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
