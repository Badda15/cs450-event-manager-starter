import { a, defineData, type ClientSchema } from '@aws-amplify/backend';

const schema = a.schema({
  UserProfile: a.model({
    name: a.string().required(),
    email: a.email().required(),
    createdEvents: a.hasMany('Event', 'createdById'),
    registrations: a.hasMany('Registration', 'userId'),
    sentInvitations: a.hasMany('Invitation', 'senderId'),
    receivedInvitations: a.hasMany('Invitation', 'recipientId')
  }).authorization((allow) => [
    allow.authenticated().to(['read']),
    allow.ownerDefinedIn('id').identityClaim('sub').to(['create', 'update'])
  ]),
  Event: a.model({
    title: a.string().required(),
    description: a.string(),
    date: a.date().required(),
    location: a.string().required(),
    guidanceUrl: a.string(),
    capacity: a.integer().required(),
    remainingSpots: a.integer().required(),
    priceCents: a.integer().required(),
    inviteOnly: a.boolean().required(),
    createdById: a.id().required(),
    creator: a.belongsTo('UserProfile', 'createdById'),
    registrations: a.hasMany('Registration', 'eventId'),
    invitations: a.hasMany('Invitation', 'eventId')
  }).authorization((allow) => [
    allow.authenticated().to(['read']),
    allow.ownerDefinedIn('createdById').identityClaim('sub').to(['create', 'update'])
  ]),
  Registration: a.model({
    eventId: a.id().required(),
    userId: a.id().required(),
    userName: a.string().required(),
    userEmail: a.email().required(),
    status: a.enum(['attending', 'not_attending']),
    event: a.belongsTo('Event', 'eventId'),
    user: a.belongsTo('UserProfile', 'userId')
  }).authorization((allow) => [
    allow.authenticated().to(['read']),
    allow.ownerDefinedIn('userId').identityClaim('sub').to(['create', 'update'])
  ]),
  Invitation: a.model({
    eventId: a.id().required(),
    senderId: a.id().required(),
    senderName: a.string().required(),
    recipientId: a.id().required(),
    recipientName: a.string().required(),
    recipientEmail: a.email().required(),
    status: a.enum(['pending', 'accepted', 'declined']),
    event: a.belongsTo('Event', 'eventId'),
    sender: a.belongsTo('UserProfile', 'senderId'),
    recipient: a.belongsTo('UserProfile', 'recipientId')
  }).authorization((allow) => [
    allow.authenticated().to(['read']),
    allow.ownerDefinedIn('senderId').identityClaim('sub').to(['create']),
    allow.ownerDefinedIn('recipientId').identityClaim('sub').to(['update'])
  ])
});

export type Schema = ClientSchema<typeof schema>;

export const data = defineData({
  schema,
  authorizationModes: {
    defaultAuthorizationMode: 'userPool'
  }
});
