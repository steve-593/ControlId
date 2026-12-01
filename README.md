# Tratativas Control iD

Interface web e API para cadastrar usuários e sincronizá-los com equipamentos Control iD (iDFace, iDFlex, iDAccess…)
pela Access API. O projeto fica na pasta [`controlid-node/`](controlid-node/); a documentação completa está em
[`controlid-node/README.md`](controlid-node/README.md).

## Como rodar

Precisa do Node.js 18.17 ou superior. Não há dependências para instalar.

```bash
npm start      # sobe a interface em http://127.0.0.1:3000
npm test       # roda os testes contra um simulador
```

Os comandos funcionam tanto na raiz quanto dentro de `controlid-node/`. Os dados cadastrados ficam em
`controlid-node/data/`, que não vai para o Git.
