/**
 * Strings of the named rooms, loaded with them (the first screen stays under its budget).
 * Same rules as `i18n.ts`.
 */
import { t as base, lang } from "./i18n";

const fr = {
  // Opening a room
  kindRoomHint:
    "Un salon porte un ID que vous choisissez, facile à dicter. L'ID mène au salon, il ne suffit pas pour y entrer.",
  roomId: "ID du salon",
  roomIdHint: "De 4 à 32 caractères : lettres sans accent, chiffres et traits d'union.",
  roomIdBad:
    "Cet ID ne convient pas : de 4 à 32 lettres sans accent et chiffres, séparés au besoin par un seul trait d'union. Il ne peut pas commencer par hush1.",
  makeUnique: "Rendre unique",
  makeUniqueHint: "Ajoute 6 caractères au hasard, pour que personne d'autre n'ait le même.",
  howToEnter: "Pour entrer",
  byApproval: "Quelqu'un ouvre la porte",
  byApprovalHint: "Chacun demande à entrer, et une personne déjà dans le salon accepte ou refuse.",
  byPassphrase: "Un mot de passe",
  byPassphraseHint: "Toute personne qui le connaît entre, sans demander.",
  roomPassphrase: "Mot de passe du salon",
  roomPassphraseHint: "Au moins 12 caractères. Communiquez-le par un autre moyen que le lien.",
  roomPassphraseShort: "Mot de passe trop court : au moins 12 caractères.",
  openRoom: "Ouvrir le salon",
  checkingId: "Vérification que l'ID est libre…",
  alreadyOpen: "«\u00a0{id}\u00a0» est déjà ouvert : quelqu'un y est en ce moment.",
  alreadyOpenHint: "Rejoignez ce salon, ou choisissez un autre ID.",
  joinRoom: "Rejoindre ce salon",
  otherId: "Choisir un autre ID",
  // Finding one
  looking: "Recherche de «\u00a0{id}\u00a0»…",
  entering: "Préparation de la connexion à «\u00a0{id}\u00a0»…",
  nobody: "Il n'y a personne dans «\u00a0{id}\u00a0»",
  nobodyHint:
    "Un salon n'est ouvert que tant que quelqu'un y est. Vérifiez l'ID avec la personne qui vous l'a donné, ou ouvrez le salon vous-même.",
  askAnyway: "Demander et attendre",
  askAnywayHint:
    "Vous pouvez aussi demander maintenant : gardez la page ouverte, et votre demande s'affichera quand quelqu'un ouvrira le salon. S'il s'ouvre avec un mot de passe, cherchez-le de nouveau.",
  // Inside
  waitingApproval: "En attente : quelqu'un dans le salon doit vous faire entrer…",
  waitingApprovalHint: "Gardez cette page ouverte. S'il n'y a personne, votre demande attend.",
  knockAs: "Votre demande porte le nom «\u00a0{name}\u00a0».",
  knockAsNobody: "Votre demande ne porte pas de nom : vous pouvez en choisir un dans Paramètres.",
  waitingRoom: "En attente de quelqu'un dans le salon…",
  alone: "Il n'y a que vous dans le salon. Il reste ouvert tant que cette page l'est.",
  shareRoom: "Invitez dans le salon",
  shareRoomHint: "Dictez l'ID, ou envoyez le lien.",
  whoApproval: "Chaque personne entre quand quelqu'un du salon accepte.",
  whoPassphrase: "Il faut le mot de passe pour entrer.",
  knocks: "Demandes d'entrée",
  knock: "Quelqu'un demande à entrer et dit s'appeler «\u00a0{name}\u00a0».",
  knockNameless: "Quelqu'un demande à entrer, sans donner de nom.",
  knockSameName: "Quelqu'un d'autre porte ce nom, dans le salon ou à l'entrée.",
  knocksCrowded:
    "D'autres personnes demandent à entrer. Répondez à celles-ci pour voir leurs demandes.",
  leaveRoom:
    "Quitter le salon ? Vos messages seront effacés de cet appareil. Les autres personnes restent dans le salon.",
  leaveSharing:
    "Quitter le salon ? Vos messages seront effacés de cet appareil, et les fichiers que vous partagez ne seront plus disponibles. Les autres personnes restent dans le salon.",
  sharedMissing: "{n} fichier(s) n'ont pas pu être lus par l'expéditeur.",
  guest: "quelqu'un",
  letIn: "Vous avez fait entrer {name}.",
  letInBy: "{by} a fait entrer {name}.",
  turnedAway: "Vous n'avez pas laissé entrer {name}.",
  turnedAwayBy: "{by} n'a pas laissé entrer {name}.",
} as const;

export type RoomKey = keyof typeof fr;

const en: Record<RoomKey, string> = {
  kindRoomHint:
    "A room has an ID you choose, easy to say aloud. The ID leads to the room, but is not enough to enter.",
  roomId: "Room ID",
  roomIdHint: "4 to 32 characters: letters without accents, digits and hyphens.",
  roomIdBad:
    "This ID cannot be used: 4 to 32 letters without accents and digits, with single hyphens between them if you like. It cannot start with hush1.",
  makeUnique: "Make it unique",
  makeUniqueHint: "Adds 6 random characters, so that nobody else has the same one.",
  howToEnter: "To enter",
  byApproval: "Someone lets them in",
  byApprovalHint: "Each person asks to enter, and someone already in the room accepts or declines.",
  byPassphrase: "A passphrase",
  byPassphraseHint: "Whoever knows it enters without asking.",
  roomPassphrase: "Room passphrase",
  roomPassphraseHint: "At least 12 characters. Give it through another channel than the link.",
  roomPassphraseShort: "Passphrase too short: at least 12 characters.",
  openRoom: "Open the room",
  checkingId: "Checking that the ID is free…",
  alreadyOpen: "“{id}” is already open: someone is in it right now.",
  alreadyOpenHint: "Join that room, or choose another ID.",
  joinRoom: "Join this room",
  otherId: "Choose another ID",
  looking: "Looking for “{id}”…",
  entering: "Preparing the connection to “{id}”…",
  nobody: "Nobody is in “{id}”",
  nobodyHint:
    "A room is open only while someone is in it. Check the ID with the person who gave it to you, or open the room yourself.",
  askAnyway: "Ask and wait",
  askAnywayHint:
    "You can also ask now: keep the page open, and your request shows up when someone opens the room. If it opens with a passphrase, look for it again.",
  waitingApproval: "Waiting: someone in the room has to let you in…",
  waitingApprovalHint: "Keep this page open. If nobody is there, your request waits.",
  knockAs: "Your request shows the name “{name}”.",
  knockAsNobody: "Your request shows no name: you can choose one in Settings.",
  waitingRoom: "Waiting for someone in the room…",
  alone: "You are alone in the room. It stays open as long as this page does.",
  shareRoom: "Invite people to the room",
  shareRoomHint: "Say the ID aloud, or send the link.",
  whoApproval: "Each person enters once someone in the room accepts.",
  whoPassphrase: "The passphrase is needed to enter.",
  knocks: "Requests to enter",
  knock: "Someone is asking to enter, and says their name is “{name}”.",
  knockNameless: "Someone is asking to enter, without giving a name.",
  knockSameName: "Someone else has that name, in the room or at its door.",
  knocksCrowded: "More people are asking to enter. Answer these to see their requests.",
  leaveRoom:
    "Leave the room? Your messages are erased from this device. The others stay in the room.",
  leaveSharing:
    "Leave the room? Your messages are erased from this device, and the files you share stop being available. The others stay in the room.",
  sharedMissing: "{n} file(s) could not be read by the sender.",
  guest: "someone",
  letIn: "You let {name} in.",
  letInBy: "{by} let {name} in.",
  turnedAway: "You did not let {name} in.",
  turnedAwayBy: "{by} did not let {name} in.",
};

const dicts = { fr, en } as const;

/** A room string, or any string of the app. */
export function t(
  key: RoomKey | Parameters<typeof base>[0],
  vars: Record<string, string | number> = {},
): string {
  if (!(key in fr)) return base(key as Parameters<typeof base>[0], vars);
  const s: string = dicts[lang.value][key as RoomKey] ?? fr[key as RoomKey];
  return s.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k] ?? ""));
}
