# email-monitoring

Reçoit les emails de `lumaris.fr.eu.org` et les range dans la base D1 `services_mail`. La lecture se fait depuis la plateforme d'administration ; ce worker n'envoie aucun email.

## Rangement

Chaque sous-domaine du premier niveau a sa propre table. Trois tables existent toujours :

| Table | Contenu |
| --- | --- |
| `main` | `…@lumaris.fr.eu.org` |
| `cloudflare_accounts` | adresses dont le domaine se termine par `.cloudflare.account.lumaris.fr.eu.org` |
| `others` | sous-domaines sans boîte |

`team@help.lumaris.fr.eu.org` va dans `help`, et `bot@alerts.security.lumaris.fr.eu.org` dans `security` : c'est le niveau collé au domaine qui compte. Trois niveaux au maximum.

Les tables sont créées au premier appel. L'ancienne table `emails` est recopiée une seule fois dans les nouvelles et n'est pas supprimée.

## Limites

- Une pièce jointe est gardée jusqu'à 1 Mo, et 4 Mo par email. Au-delà, seuls son nom et sa taille sont gardés : une ligne D1 ne dépasse pas 2 Mo.
- Au-delà de 400 Mo, les emails les plus anciens sont supprimés, sauf ceux marqués « important ».
- Si l'enregistrement échoue, l'expéditeur reçoit un refus. L'email ne disparaît pas en silence.

## Accès

- `email()` : Cloudflare Email Routing.
- `Mailbox` : point d'entrée privé, joignable uniquement par la liaison de service d'`admin-worker`.
- `POST /` : réservé à un autre fournisseur, fermé tant que le secret `EMAIL_INGEST_TOKEN` (32 caractères ou plus) n'existe pas.

## Recevoir une adresse de sous-domaine

Cloudflare n'accepte une règle « tout recevoir » que sur le domaine principal. Pour un sous-domaine :

1. l'ajouter une fois dans **Email Routing → Settings → Subdomains**, ce qui crée ses enregistrements MX ;
2. créer une règle par adresse vers `email-monitoring`. La page Emails de l'administration le fait.

## Commandes

```bash
npm install
npm test
npm run deploy
```
