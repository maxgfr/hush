/**
 * Strings of the drop screens, loaded with them (the first screen stays under its budget).
 * Same rules as `i18n.ts`.
 */
import { t as base, lang } from "./i18n";

const fr = {
  pickFiles: "Choisir des fichiers",
  pickFolder: "Choisir un dossier",
  dropHere: "Déposez ici des fichiers ou des dossiers",
  dropToAdd: "Déposez pour ajouter",
  filesSummary: "{n} fichier(s) · {size}",
  remove: "Retirer",
  dropFor: "Pour",
  dropForLink: "Un lien",
  dropForPeople: "Contacts",
  dropForMe: "Moi (mes appareils)",
  dropForId: "Un ID",
  dropIdHint:
    "Choisissez un ID facile à dicter. Les fichiers restent sur votre appareil : ceux qui entrent les reçoivent directement, tant que cette page est ouverte. Rien n'est stocké sur un serveur.",
  dropPeopleHint:
    "Scellé à leur clé et signé par vous : le lien ne contient aucune clé, seuls eux peuvent l'ouvrir.",
  dropNeedsContacts: "Pour sceller à quelqu'un, déverrouillez vos contacts.",
  dropNoContacts: "Aucun contact enregistré pour l'instant.",
  dropOnce: "Supprimer après le premier téléchargement",
  dropOnceHint: "Seulement pour un lien ou un seul contact : les autres ne trouveraient plus rien.",
  dropP2pOnly: "Pair à pair uniquement, rien n'est stocké",
  dropP2pOnlyHint: "Le lien ne marche que tant que cette page reste ouverte.",
  dropAutoHint:
    "Si vous êtes tous deux en ligne, les fichiers passent directement. Sinon, une copie chiffrée attend sur des serveurs publics jusqu'à l'expiration. Ces serveurs ne voient que du chiffré.",
  dropNoServers: "Aucun serveur de fichiers : les fichiers ne passeront qu'en direct (Paramètres).",
  sealAndSend: "Chiffrer et créer le lien",
  sealing: "Chiffrement… {p} %",
  uploadingCopy: "Envoi de la copie chiffrée… {p} %",
  copyReady: "La copie chiffrée est en ligne : vous pouvez fermer cette page.",
  copyOn: "Stockée sur {servers}",
  p2pWaiting: "Si quelqu'un ouvre le lien maintenant, les fichiers passent directement.",
  p2pOnlyWaiting:
    "Gardez cette page ouverte : les fichiers passent directement quand le lien est ouvert.",
  p2pSending: "Lien ouvert : envoi direct en cours",
  p2pDelivered: "Livré directement (SHA-256 vérifié de l'autre côté)",
  dropFailedSend: "L'envoi a échoué : {e}",
  deleteCopy: "Supprimer des serveurs",
  copyDeleted: "Supprimé des serveurs",
  cancelSend: "Annuler l'envoi",
  sendMore: "Envoyer d'autres fichiers",
  dropLeaveConfirm:
    "Ces fichiers ne sont pas encore livrés. Arrêter leur envoi ? Leur lien peut cesser de fonctionner.",
  sealedLinkHint:
    "Ce lien ne contient aucune clé : seules les personnes choisies peuvent l'ouvrir, avec leur identité. Il peut circuler n'importe où.",
  dropOnceShort: "supprimé après le premier téléchargement",
  dropManyShort: "téléchargeable plusieurs fois",
  filesForYou: "Des fichiers pour vous",
  dropFrom: "De {id} (signature vérifiée)",
  opening: "Ouverture…",
  availableFor: "Disponible encore {t}",
  downloadAll: "Tout télécharger",
  dropSenderOnline: "L'expéditeur est en ligne : transfert direct",
  dropFromCopy: "Depuis la copie chiffrée",
  dropWaitingSender: "Connexion à l’expéditeur… Gardez cette page ouverte.",
  dropSlow:
    "La connexion prend plus de temps que prévu. Vérifiez que l’expéditeur a toujours sa page ouverte ; nous réessayons.",
  dropNoDirect:
    "Impossible d’établir une connexion directe pour le moment. Essayez un autre réseau ou demandez un lien avec copie chiffrée.",
  dropTaken: "Ce lien direct est déjà utilisé par un autre destinataire.",
  retryCopy:
    "Le transfert direct a été interrompu. Téléchargez de nouveau depuis la copie chiffrée.",
  dropPreparing: "L’expéditeur prépare la liste des fichiers…",
  dropCopyUnavailable:
    "La copie chiffrée est indisponible. Gardez cette page ouverte pour un transfert direct.",
  dropDeleteFailed: "La suppression n’a pas été confirmée par tous les serveurs. Réessayez.",
  dropDirectOnly: "Lien direct à usage unique",
  saving: "Téléchargement… {p} %",
  savedVerified: "Téléchargé, chaque octet vérifié",
  showFiles: "Voir les fichiers",
  hideFiles: "Masquer les fichiers",
  showMore: "Afficher plus (encore {n})",
  downloadProgress: "Téléchargement de tous les fichiers",
  sharedPreparing: "Préparation des fichiers…",
  sharedHint: "Proposés à chaque personne qui entre, tant que cette page est ouverte.",
  sharedDelivered: "Chaque fichier a été reçu au moins une fois.",
  sharedUnreadable: "{n} fichier(s) illisible(s), non partagé(s).",
  tooManyFiles: "Trop de fichiers à la fois : {n} au plus ici.",
  dropConfirm:
    "Ce lien est à usage unique et sa copie chiffrée est encore en ligne. Vérifiez que vous avez bien {n} fichier(s) sur votre appareil, puis supprimez-la. Sinon, elle reste jusqu'à l'expiration du lien.",
  dropConfirmDelete: "J'ai tout reçu, supprimer la copie",
  dropSaveAgain: "Télécharger à nouveau",
  dropDeletedNote: "Lien à usage unique : la copie a été supprimée des serveurs.",
  wrongPassphrase: "Mauvais mot de passe.",
  dropExpired: "Ce dépôt a expiré.",
  dropGone:
    "Ce dépôt n'est plus sur ses serveurs : il a déjà été téléchargé (lien à usage unique), l'expéditeur l'a supprimé, ou il a expiré.",
  dropGoneWait:
    "Si l'expéditeur a encore sa page ouverte, les fichiers arriveront directement ici.",
  senderGone: "L'expéditeur n'est plus en ligne et ce lien n'a pas de copie.",
  downloadFailed: "Le téléchargement a échoué. Réessayez.",
  notForYou: "Ce dépôt n'est pas scellé pour vous.",
  needIdentity: "Ce dépôt est scellé à une identité : déverrouillez vos contacts pour l'ouvrir.",
  folder: "Dossier",
} as const;

export type DropKey = keyof typeof fr;

const en: Record<DropKey, string> = {
  pickFiles: "Choose files",
  pickFolder: "Choose a folder",
  dropHere: "Drop files or folders here",
  dropToAdd: "Drop to add",
  filesSummary: "{n} file(s) · {size}",
  remove: "Remove",
  dropFor: "For",
  dropForLink: "A link",
  dropForPeople: "Contacts",
  dropForMe: "Me (my devices)",
  dropForId: "An ID",
  dropIdHint:
    "Choose an ID that is easy to say aloud. The files stay on your device: whoever enters gets them directly, as long as this page is open. Nothing is stored on a server.",
  dropPeopleHint:
    "Sealed to their key and signed by you: the link holds no key, only they can open it.",
  dropNeedsContacts: "To seal to someone, unlock your contacts.",
  dropNoContacts: "No saved contacts yet.",
  dropOnce: "Delete after the first download",
  dropOnceHint: "Only for a link or a single contact: the others would find nothing left.",
  dropP2pOnly: "Peer to peer only, nothing is stored",
  dropP2pOnlyHint: "The link works only while this page stays open.",
  dropAutoHint:
    "If you are both online, the files go directly. Otherwise a sealed copy waits on public servers until it expires. Those servers only see ciphertext.",
  dropNoServers: "No file server: files will only go directly (Settings).",
  sealAndSend: "Encrypt and create the link",
  sealing: "Encrypting… {p}%",
  uploadingCopy: "Uploading the sealed copy… {p}%",
  copyReady: "The sealed copy is online: you can close this page.",
  copyOn: "Stored on {servers}",
  p2pWaiting: "If someone opens the link now, the files go directly.",
  p2pOnlyWaiting: "Keep this page open: the files go directly when the link is opened.",
  p2pSending: "Link opened: sending directly",
  p2pDelivered: "Delivered directly (SHA-256 checked on their side)",
  dropFailedSend: "Sending failed: {e}",
  deleteCopy: "Delete from the servers",
  copyDeleted: "Deleted from the servers",
  cancelSend: "Cancel",
  sendMore: "Send more files",
  dropLeaveConfirm:
    "These files are not delivered yet. Stop sending them? Their link may stop working.",
  sealedLinkHint:
    "This link holds no key: only the people you chose can open it, with their identity. It can travel anywhere.",
  dropOnceShort: "deleted after the first download",
  dropManyShort: "can be downloaded several times",
  filesForYou: "Files for you",
  dropFrom: "From {id} (signature verified)",
  opening: "Opening…",
  availableFor: "Available for {t}",
  downloadAll: "Download all",
  dropSenderOnline: "The sender is online: direct transfer",
  dropFromCopy: "From the sealed copy",
  dropWaitingSender: "Connecting to the sender… Keep this page open.",
  dropSlow:
    "Connecting is taking longer than expected. Check that the sender’s page is still open; we are retrying.",
  dropNoDirect:
    "A direct connection could not be established yet. Try another network or ask for a link with an encrypted copy.",
  dropTaken: "This direct link is already in use by another recipient.",
  retryCopy: "The direct transfer was interrupted. Download again from the sealed copy.",
  dropPreparing: "The sender is preparing the file list…",
  dropCopyUnavailable: "The sealed copy is unavailable. Keep this page open for a direct transfer.",
  dropDeleteFailed: "Not all servers confirmed deletion. Try again.",
  dropDirectOnly: "Single-use direct link",
  saving: "Downloading… {p}%",
  savedVerified: "Downloaded, every byte verified",
  showFiles: "Show the files",
  hideFiles: "Hide the files",
  showMore: "Show more ({n} left)",
  downloadProgress: "Downloading all the files",
  sharedPreparing: "Preparing the files…",
  sharedHint: "Offered to each person who enters, as long as this page is open.",
  sharedDelivered: "Each file was received at least once.",
  sharedUnreadable: "{n} file(s) could not be read and are not shared.",
  tooManyFiles: "Too many files at once: {n} at most here.",
  dropConfirm:
    "This link works once, and its sealed copy is still online. Check that you have {n} file(s) on your device, then delete it. Otherwise it stays until the link expires.",
  dropConfirmDelete: "I have everything, delete the copy",
  dropSaveAgain: "Download again",
  dropDeletedNote: "One-time link: the copy was deleted from the servers.",
  wrongPassphrase: "Wrong passphrase.",
  dropExpired: "This drop has expired.",
  dropGone:
    "This drop is no longer on its servers: it was already downloaded (one-time link), the sender deleted it, or it expired.",
  dropGoneWait: "If the sender still has their page open, the files will come straight here.",
  senderGone: "The sender is no longer online and this link has no copy.",
  downloadFailed: "The download failed. Try again.",
  notForYou: "This drop is not sealed to you.",
  needIdentity: "This drop is sealed to an identity: unlock your contacts to open it.",
  folder: "Folder",
};

const dicts = { fr, en } as const;

/** A drop string, or any string of the app. */
export function t(
  key: DropKey | Parameters<typeof base>[0],
  vars: Record<string, string | number> = {},
): string {
  if (!(key in fr)) return base(key as Parameters<typeof base>[0], vars);
  const s: string = dicts[lang.value][key as DropKey] ?? fr[key as DropKey];
  return s.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k] ?? ""));
}
