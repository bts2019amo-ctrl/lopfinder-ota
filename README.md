# Lopfinder OTA Installer

Sistema de instalação **OTA** de IPAs já assinadas.

## Como funciona

1. Você entra no **Admin** (`/admin`) com a senha `joaoneto13`
2. Faz upload de uma ou várias IPAs assinadas
3. O cliente abre `/install` no iPhone
4. Clica em **Instalar IPA**
5. O servidor gera um **link temporário** (30 min)
6. O iPhone mostra o popup nativo de instalação OTA (`itms-services`)

## Rodar

```bash
cd lopfinder-ota
PORT=3080 BASE_URL=https://seu-dominio.com node server.js
```

- **Admin:** `https://seu-dominio.com/admin`
- **Senha:** `joaoneto13`
- **Instalação:** `https://seu-dominio.com/install`

## Importante (iOS)

- A IPA **já precisa estar assinada** (certificado válido)
- O servidor precisa de **HTTPS** em produção (iOS bloqueia OTA em HTTP)
- Defina `BASE_URL` com o domínio público HTTPS
- Cliente precisa confiar no perfil em Ajustes se for enterprise/ad-hoc

## Estrutura

```
lopfinder-ota/
  server.js          # backend zero-deps
  public/
    admin.html       # painel upload
    install.html     # página do cliente
    index.html
  uploads/           # IPAs (gerado)
  plists/            # manifests temporários
  data/              # apps.json + tokens
```

Zero dependências npm. Só Node.js.
