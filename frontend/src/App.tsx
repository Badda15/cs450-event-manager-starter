import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  confirmSignUp,
  fetchUserAttributes,
  getCurrentUser,
  signIn,
  signOut as amplifySignOut,
  signUp
} from 'aws-amplify/auth';
import { client } from './amplifyClient';
import type { Schema } from '../../amplify/data/resource';

type User = { id: string; name: string; email: string };
type EventItem = {
  id: string;
  title: string;
  date: string;
  location: string;
  guidanceUrl: string | null;
  capacity: number;
  remainingSpots: number;
  registeredCount: number;
  priceCents: number;
  description: string | null;
  inviteOnly: boolean;
  viewerRsvpStatus: 'attending' | 'not_attending' | null;
  creator: { id: string; name: string };
};
type EventGuest = {
  id: string;
  name: string;
  email: string;
  status: 'invited' | 'attending' | 'declined';
};
type Attendance = {
  capacity: number;
  remainingSpots: number;
  attendingCount: number;
  statusCounts: { invited: number; attending: number; declined: number };
  guests: EventGuest[];
};
type Invitation = {
  id: string;
  createdAt: string;
  sender: { name: string };
  event: EventItem;
};
type Page = 'discover' | 'my-events' | 'invitations' | 'create';
type EventRecord = Schema['Event']['type'];
type ProfileRecord = Schema['UserProfile']['type'];
type RegistrationRecord = Schema['Registration']['type'];
type InvitationRecord = Schema['Invitation']['type'];

type PageResult<T> = {
  data: (T | null)[];
  errors?: { message: string }[];
  nextToken?: string | null;
};

function throwDataErrors(errors?: { message: string }[]) {
  if (errors?.length) {
    throw new Error(errors.map((item) => item.message).join('; '));
  }
}

async function listAll<T>(fetchPage: (nextToken?: string) => Promise<PageResult<T>>) {
  const records: T[] = [];
  let nextToken: string | null | undefined;
  do {
    const result = await fetchPage(nextToken || undefined);
    throwDataErrors(result.errors);
    records.push(...result.data.filter((record): record is T => record !== null));
    nextToken = result.nextToken;
  } while (nextToken);
  return records;
}

function requireRecord<T>(record: T | null | undefined, message: string): T {
  if (!record) throw new Error(message);
  return record;
}

function isUnauthenticated(error: unknown) {
  return error instanceof Error && (
    error.name === 'UserUnAuthenticatedException' ||
    error.name === 'NotAuthorizedException'
  );
}

function normalizeEmail(email: string) {
  return email.trim().toLowerCase();
}

function validateEventInput(payload: ReturnType<typeof eventPayload>) {
  const date = new Date(`${payload.date}T00:00:00.000Z`);
  if (!payload.title || payload.title.length > 120) throw new Error('Title is required and must be 120 characters or fewer.');
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== payload.date) throw new Error('Date must be a valid calendar date.');
  if (!payload.location || payload.location.length > 200) throw new Error('Location is required and must be 200 characters or fewer.');
  if (payload.guidanceUrl && (!/^https?:\/\//i.test(payload.guidanceUrl) || !URL.canParse(payload.guidanceUrl))) {
    throw new Error('Directions links must be valid HTTP or HTTPS URLs.');
  }
  if (!Number.isInteger(payload.capacity) || payload.capacity < 0 || payload.capacity > 100000) throw new Error('Capacity must be a whole number from 0 to 100000.');
  if (!Number.isFinite(payload.price) || payload.price < 0 || payload.price > 10000) throw new Error('Price must be between 0 and 10000.');
  if (payload.description.length > 1000) throw new Error('Description must be 1000 characters or fewer.');
  if (payload.inviteEmails.length > 100 || payload.inviteEmails.some((email) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
    throw new Error('Enter up to 100 valid email addresses for invitations.');
  }
}

async function loadProfiles() {
  return listAll<ProfileRecord>((nextToken) =>
    client.models.UserProfile.list({ limit: 1000, nextToken })
  );
}

async function loadEventRecords() {
  return listAll<EventRecord>((nextToken) =>
    client.models.Event.list({ limit: 1000, nextToken })
  );
}

async function loadRegistrations() {
  return listAll<RegistrationRecord>((nextToken) =>
    client.models.Registration.list({ limit: 1000, nextToken })
  );
}

async function loadAllInvitations() {
  return listAll<InvitationRecord>((nextToken) =>
    client.models.Invitation.list({ limit: 1000, nextToken })
  );
}

async function ensureProfile(id: string, name: string, email: string): Promise<User> {
  const result = await client.models.UserProfile.get({ id });
  throwDataErrors(result.errors);
  let profile = result.data;
  if (!profile) {
    const created = await client.models.UserProfile.create({ id, name, email });
    throwDataErrors(created.errors);
    profile = requireRecord(created.data, 'Could not create your profile.');
  }
  return { id: profile.id, name: profile.name, email: profile.email };
}

function toEventItem(
  event: EventRecord,
  profiles: Map<string, ProfileRecord>,
  registrations: RegistrationRecord[],
  currentUserId: string
): EventItem {
  const eventRegistrations = registrations.filter((registration) => registration.eventId === event.id);
  const attending = eventRegistrations.filter((registration) => registration.status === 'attending');
  const viewerRegistration = eventRegistrations.find((registration) => registration.userId === currentUserId);
  const creator = profiles.get(event.createdById);
  return {
    id: event.id,
    title: event.title,
    date: event.date,
    location: event.location,
    guidanceUrl: event.guidanceUrl ?? null,
    capacity: event.capacity,
    remainingSpots: Math.max(0, event.capacity - attending.length),
    registeredCount: attending.length,
    priceCents: event.priceCents,
    description: event.description ?? null,
    inviteOnly: event.inviteOnly,
    viewerRsvpStatus: viewerRegistration
      ? viewerRegistration.status === 'attending' ? 'attending' : 'not_attending'
      : null,
    creator: creator ? { id: creator.id, name: creator.name } : { id: event.createdById, name: 'Community host' }
  };
}

function formatDate(value: string, options: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric', year: 'numeric' }) {
  const [year, month, day] = value.split('-').map(Number);
  return new Intl.DateTimeFormat('en-US', { ...options, timeZone: 'UTC' })
    .format(new Date(Date.UTC(year, month - 1, day)));
}

function formatPrice(cents: number) {
  return cents === 0 ? 'Free' : new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD'
  }).format(cents / 100);
}

function eventPayload(form: HTMLFormElement) {
  const values = new FormData(form);
  return {
    title: String(values.get('title') || '').trim(),
    date: String(values.get('date') || ''),
    location: String(values.get('location') || '').trim(),
    guidanceUrl: String(values.get('guidanceUrl') || '').trim(),
    capacity: Number(values.get('capacity')),
    price: Number(values.get('price') || 0),
    description: String(values.get('description') || '').trim(),
    inviteOnly: values.get('inviteOnly') === 'on',
    inviteEmails: String(values.get('inviteEmails') || '')
      .split(/[\n,;]/)
      .map((email) => email.trim())
      .filter(Boolean)
  };
}

function EventCard({
  event,
  currentUser,
  page,
  onRsvp,
  onEdit,
  onInvite,
  busy,
  attendance,
  attendanceLoading,
  attendanceExpanded,
  onToggleAttendance
}: {
  event: EventItem;
  currentUser: User;
  page: Page;
  onRsvp: (event: EventItem, status: 'attending' | 'not_attending') => void;
  onEdit: (event: EventItem) => void;
  onInvite: (event: EventItem) => void;
  busy: boolean;
  attendance?: Attendance;
  attendanceLoading: boolean;
  attendanceExpanded: boolean;
  onToggleAttendance: (event: EventItem) => void;
}) {
  const isOwner = event.creator.id === currentUser.id;
  const full = event.remainingSpots === 0 || event.capacity === 0;
  const fillPercentage = event.capacity > 0 ? (event.registeredCount / event.capacity) * 100 : 100;
  const isAlmostFull = !full && event.capacity > 0 && fillPercentage >= 90;

  return (
    <article className="event-card">
      <div className="event-date">
        <span>{formatDate(event.date, { month: 'short' }).toUpperCase()}</span>
        <strong>{event.date.slice(-2)}</strong>
        <small>{event.date.slice(0, 4)}</small>
      </div>
      <div className="event-main">
        <div className="event-kicker">
          <span>{formatDate(event.date, { weekday: 'long', month: 'long', day: 'numeric' })}</span>
          {event.inviteOnly && <span className="availability">INVITE ONLY</span>}
          {isAlmostFull && <span className="availability availability-warning">≥ 90% CAPACITY (ALMOST FULL)</span>}
          <span className={`availability ${full ? 'availability-full' : ''}`}>
            {full ? 'SOLD OUT' : `${event.remainingSpots} SPOTS LEFT`}
          </span>
        </div>
        <h3>{event.title}</h3>
        <p className="event-place">{event.location} <span>·</span> hosted by {event.creator.name}</p>
        {event.description && <p className="event-description">{event.description}</p>}
        {event.guidanceUrl && (
          <a className="map-link" href={event.guidanceUrl} target="_blank" rel="noreferrer">
            OPEN DIRECTIONS <span aria-hidden="true">↗</span>
          </a>
        )}
        <div className="event-meta">
          <span>{event.registeredCount} / {event.capacity} REGISTERED</span>
          <span>{formatPrice(event.priceCents)}</span>
        </div>
      </div>
      <div className="event-actions">
        {page === 'discover' && (
          <>
            <button
              className={event.viewerRsvpStatus === 'attending' ? 'button button-quiet' : 'button button-light'}
              type="button"
              aria-pressed={event.viewerRsvpStatus === 'attending'}
              disabled={busy || event.viewerRsvpStatus === 'attending'}
              onClick={() => onRsvp(event, 'attending')}
            >
              {busy ? 'PLEASE WAIT' : event.viewerRsvpStatus === 'attending' ? 'ATTENDING' : full ? 'ATTEND · FULL' : 'ATTEND'}
            </button>
            <button
              className={event.viewerRsvpStatus === 'not_attending' ? 'button button-quiet' : 'button button-light'}
              type="button"
              aria-pressed={event.viewerRsvpStatus === 'not_attending'}
              disabled={busy || event.viewerRsvpStatus === 'not_attending'}
              onClick={() => onRsvp(event, 'not_attending')}
            >
              {busy ? 'PLEASE WAIT' : 'NOT ATTENDING'}
            </button>
          </>
        )}
        {page === 'my-events' && isOwner && (
          <>
            <button
              className="button button-quiet"
              type="button"
              aria-expanded={attendanceExpanded}
              onClick={() => onToggleAttendance(event)}
            >
              {attendanceLoading ? 'LOADING…' : attendanceExpanded ? 'HIDE GUESTS' : 'GUEST LIST'}
            </button>
            <button className="button button-quiet" type="button" onClick={() => onEdit(event)}>EDIT EVENT</button>
            <button className="button button-light" type="button" onClick={() => onInvite(event)}>INVITE PEOPLE</button>
          </>
        )}
      </div>
      {page === 'my-events' && isOwner && attendanceExpanded && (
        <section className="attendance-panel" aria-label={`${event.title} attendance`}>
          <div className="attendance-summary">
            <span>{attendance?.statusCounts.invited ?? 0} INVITED</span>
            <span>{attendance?.statusCounts.attending ?? event.registeredCount} ATTENDING</span>
            <span>{attendance?.statusCounts.declined ?? 0} DECLINED</span>
            <span>{attendance?.remainingSpots ?? event.remainingSpots} SPOTS LEFT</span>
          </div>
          {attendanceLoading ? (
            <p className="attendance-empty">Loading guest list…</p>
          ) : attendance?.guests.length ? (
            <ul className="attendance-guests">
              {attendance.guests.map((guest) => (
                <li key={guest.id}>
                  <span><strong>{guest.name}</strong><small>{guest.email}</small></span>
                  <span className={`guest-status guest-status-${guest.status}`}>{guest.status}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="attendance-empty">No guests or RSVPs yet.</p>
          )}
        </section>
      )}
    </article>
  );
}

export default function App() {
  const [user, setUser] = useState<User | null>(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [authMode, setAuthMode] = useState<'login' | 'register'>('login');
  const [confirmingSignUp, setConfirmingSignUp] = useState(false);
  const [confirmationEmail, setConfirmationEmail] = useState('');
  const [confirmationPassword, setConfirmationPassword] = useState('');
  const [page, setPage] = useState<Page>('discover');
  const [eventScope, setEventScope] = useState<'hosted' | 'attending'>('hosted');
  const [events, setEvents] = useState<EventItem[]>([]);
  const [attendanceByEvent, setAttendanceByEvent] = useState<Record<string, Attendance>>({});
  const [attendanceLoadingEvent, setAttendanceLoadingEvent] = useState('');
  const [expandedAttendanceEvent, setExpandedAttendanceEvent] = useState('');
  const [invitations, setInvitations] = useState<Invitation[]>([]);
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [busyEvent, setBusyEvent] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [query, setQuery] = useState('');
  const [editing, setEditing] = useState<EventItem | null>(null);
  const [inviting, setInviting] = useState<EventItem | null>(null);
  const [searchInput, setSearchInput] = useState('');

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const currentUser = await getCurrentUser();
        const attributes = await fetchUserAttributes();
        const profile = await ensureProfile(
          currentUser.userId,
          attributes.name?.trim() || 'Community member',
          normalizeEmail(attributes.email || currentUser.username)
        );
        if (active) setUser(profile);
      } catch (requestError) {
        if (active && !isUnauthenticated(requestError)) {
          setError(requestError instanceof Error ? requestError.message : 'Could not restore your session.');
        }
      } finally {
        if (active) setAuthChecked(true);
      }
    })();
    return () => { active = false; };
  }, []);

  const loadEvents = useCallback(async () => {
    if (!user) return;
    setLoading(true);
    setError('');
    try {
      const [allEvents, profiles, registrations, allInvitations] = await Promise.all([
        loadEventRecords(),
        loadProfiles(),
        loadRegistrations(),
        loadAllInvitations()
      ]);
      const profilesById = new Map(profiles.map((profile) => [profile.id, profile] as const));
      const invitationsForUser = new Set(
        allInvitations.filter((invitation) => invitation.recipientId === user.id).map((invitation) => invitation.eventId)
      );
      const today = new Date().toISOString().slice(0, 10);
      const matchingEvents = allEvents.filter((item) => {
        if (page === 'my-events') {
          return eventScope === 'hosted'
            ? item.createdById === user.id
            : registrations.some((registration) =>
              registration.eventId === item.id && registration.userId === user.id && registration.status === 'attending'
            ) && (
              !item.inviteOnly || item.createdById === user.id || invitationsForUser.has(item.id)
            );
        }
        const discoverable = item.date >= today && (
          !item.inviteOnly || item.createdById === user.id || invitationsForUser.has(item.id)
        );
        const searchable = !query || [item.title, item.description || '', item.location]
          .some((value) => value.toLocaleLowerCase().includes(query.toLocaleLowerCase()));
        return discoverable && searchable;
      });
      matchingEvents.sort((first, second) =>
        first.date.localeCompare(second.date) || second.createdAt.localeCompare(first.createdAt)
      );
      setEvents(matchingEvents.map((item) => toEventItem(item, profilesById, registrations, user.id)));
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : 'Could not load events.');
    } finally {
      setLoading(false);
    }
  }, [eventScope, page, query, user]);

  const loadInvitations = useCallback(async () => {
    if (!user || page !== 'invitations') return;
    setLoading(true);
    setError('');
    try {
      const [allInvitations, eventsList, profiles, registrations] = await Promise.all([
        loadAllInvitations(),
        loadEventRecords(),
        loadProfiles(),
        loadRegistrations()
      ]);
      const profilesById = new Map(profiles.map((profile) => [profile.id, profile] as const));
      const pending = allInvitations
        .filter((invitation) => invitation.recipientId === user.id && invitation.status === 'pending')
        .sort((first, second) => second.createdAt.localeCompare(first.createdAt));
      setInvitations(pending.flatMap((invitation) => {
        const event = eventsList.find((item) => item.id === invitation.eventId);
        if (!event) return [];
        return [{
          id: invitation.id,
          createdAt: invitation.createdAt,
          sender: { name: invitation.senderName },
          event: toEventItem(event, profilesById, registrations, user.id)
        }];
      }));
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : 'Could not load invitations.');
    } finally {
      setLoading(false);
    }
  }, [page, user]);

  useEffect(() => {
    if (page === 'invitations') void loadInvitations();
    else if (page !== 'create') void loadEvents();
  }, [page, loadEvents, loadInvitations]);

  async function handleAuthSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    setSubmitting(true);
    setError('');
    setNotice('');
    try {
      const email = normalizeEmail(String(values.get('email') || ''));
      const password = String(values.get('password') || '');
      if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        throw new Error('Enter a valid email address with 254 characters or fewer.');
      }
      if (password.length > 128 || (authMode === 'register' && password.length < 10)) {
        throw new Error(authMode === 'register' ? 'Use a password between 10 and 128 characters.' : 'Password must be 128 characters or fewer.');
      }
      if (authMode === 'register') {
        const name = String(values.get('name') || '').trim();
        if (!name || name.length > 80) throw new Error('Name is required and must be 80 characters or fewer.');
        const result = await signUp({
          username: email,
          password,
          options: { userAttributes: { email, name } }
        });
        if (!result.isSignUpComplete) {
          setConfirmationEmail(email);
          setConfirmationPassword(password);
          setConfirmingSignUp(true);
          setNotice('Check your email for a confirmation code to finish creating your account.');
          return;
        }
      }
      const result = await signIn({ username: email, password });
      if (!result.isSignedIn) throw new Error('Your sign-in needs an additional verification step.');
      const currentUser = await getCurrentUser();
      const attributes = await fetchUserAttributes();
      setUser(await ensureProfile(
        currentUser.userId,
        attributes.name?.trim() || 'Community member',
        normalizeEmail(attributes.email || email)
      ));
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : 'Could not authenticate.');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleConfirmationSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const confirmationCode = String(new FormData(event.currentTarget).get('confirmationCode') || '').trim();
    setSubmitting(true);
    setError('');
    try {
      await confirmSignUp({ username: confirmationEmail, confirmationCode });
      const result = await signIn({ username: confirmationEmail, password: confirmationPassword });
      if (!result.isSignedIn) throw new Error('Your sign-in needs an additional verification step.');
      const currentUser = await getCurrentUser();
      const attributes = await fetchUserAttributes();
      setUser(await ensureProfile(
        currentUser.userId,
        attributes.name?.trim() || 'Community member',
        normalizeEmail(attributes.email || confirmationEmail)
      ));
      setConfirmingSignUp(false);
      setConfirmationPassword('');
      setNotice('');
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : 'Could not confirm your account.');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSignOut() {
    setError('');
    try {
      await amplifySignOut();
      setUser(null);
      setPage('discover');
      setEvents([]);
      setInvitations([]);
      setAttendanceByEvent({});
      setExpandedAttendanceEvent('');
      setAttendanceLoadingEvent('');
      setBusyEvent('');
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : 'Could not sign out.');
    }
  }

  async function handleEventSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!user) return;
    const payload = eventPayload(event.currentTarget);
    setSubmitting(true);
    setError('');
    setNotice('');
    try {
      validateEventInput(payload);
      let savedEvent: EventRecord;
      if (editing) {
        const [registrations, existing] = await Promise.all([
          loadRegistrations(),
          client.models.Event.get({ id: editing.id })
        ]);
        throwDataErrors(existing.errors);
        const existingEvent = requireRecord(existing.data, 'Event not found.');
        if (existingEvent.createdById !== user.id) throw new Error('Only the event creator can edit this event.');
        const attendingCount = registrations.filter((registration) =>
          registration.eventId === editing.id && registration.status === 'attending'
        ).length;
        if (payload.capacity < attendingCount) {
          throw new Error('Capacity cannot be lower than the number of people already registered.');
        }
        const update = await client.models.Event.update({
          id: editing.id,
          title: payload.title,
          date: payload.date,
          location: payload.location,
          guidanceUrl: payload.guidanceUrl || null,
          capacity: payload.capacity,
          remainingSpots: payload.capacity - attendingCount,
          priceCents: Math.round(payload.price * 100),
          description: payload.description || null,
          inviteOnly: payload.inviteOnly
        });
        throwDataErrors(update.errors);
        savedEvent = requireRecord(update.data, 'Could not update the event.');
      } else {
        let inviteRecipients: ProfileRecord[] = [];
        if (payload.inviteEmails.length) {
          const profiles = await loadProfiles();
          const profilesByEmail = new Map(profiles.map((profile) => [normalizeEmail(profile.email), profile] as const));
          const emails = [...new Set(payload.inviteEmails.map(normalizeEmail))];
          const unknownEmails = emails.filter((email) => !profilesByEmail.has(email));
          if (unknownEmails.length) {
            throw new Error(`No registered account found for: ${unknownEmails.join(', ')}`);
          }
          inviteRecipients = emails
            .map((email) => profilesByEmail.get(email))
            .filter((profile): profile is ProfileRecord => profile !== undefined && profile.id !== user.id);
        }
        const created = await client.models.Event.create({
          title: payload.title,
          date: payload.date,
          location: payload.location,
          guidanceUrl: payload.guidanceUrl || null,
          capacity: payload.capacity,
          remainingSpots: payload.capacity,
          priceCents: Math.round(payload.price * 100),
          description: payload.description || null,
          inviteOnly: payload.inviteOnly,
          createdById: user.id
        });
        throwDataErrors(created.errors);
        savedEvent = requireRecord(created.data, 'Could not create the event.');
        for (const recipient of inviteRecipients) {
          const invitationResult = await client.models.Invitation.create({
            eventId: savedEvent.id,
            senderId: user.id,
            senderName: user.name,
            recipientId: recipient.id,
            recipientName: recipient.name,
            recipientEmail: recipient.email,
            status: 'pending'
          });
          throwDataErrors(invitationResult.errors);
          requireRecord(invitationResult.data, 'Could not send an invitation.');
        }
      }
      const [profiles, registrations] = await Promise.all([loadProfiles(), loadRegistrations()]);
      const result = toEventItem(savedEvent, new Map(profiles.map((profile) => [profile.id, profile] as const)), registrations, user.id);
      setNotice(editing ? 'Event details saved.' : 'Event created and published.');
      setEditing(null);
      setPage('my-events');
      setEventScope('hosted');
      if (!editing && payload.inviteEmails.length) {
        setNotice('Event created and invitations sent.');
      }
      setAttendanceByEvent((current) => {
        const updated = { ...current };
        delete updated[result.id];
        return updated;
      });
      setEvents((current) => [result, ...current.filter((item) => item.id !== result.id)]);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : 'Could not save the event.');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleRsvp(event: EventItem, status: 'attending' | 'not_attending') {
    if (!user) return;
    setBusyEvent(event.id);
    setError('');
    setNotice('');
    try {
      const [eventResult, registrations, allInvitations] = await Promise.all([
        client.models.Event.get({ id: event.id }),
        loadRegistrations(),
        loadAllInvitations()
      ]);
      throwDataErrors(eventResult.errors);
      const eventRecord = requireRecord(eventResult.data, 'Event not found.');
      const currentRegistration = registrations.find((registration) =>
        registration.eventId === event.id && registration.userId === user.id
      );
      const invitation = allInvitations.find((item) =>
        item.eventId === event.id && item.recipientId === user.id
      );
      if (status === 'attending' && eventRecord.date < new Date().toISOString().slice(0, 10)) {
        throw new Error('Registration for this event is closed.');
      }
      if (eventRecord.inviteOnly && eventRecord.createdById !== user.id && !invitation && !currentRegistration) {
        throw new Error('This event is by invitation only.');
      }
      const attendingCount = registrations.filter((registration) =>
        registration.eventId === event.id && registration.status === 'attending'
      ).length;
      if (status === 'attending' && currentRegistration?.status !== 'attending' && attendingCount >= eventRecord.capacity) {
        throw new Error('This event is full.');
      }
      const registrationResult = currentRegistration
        ? await client.models.Registration.update({
          id: currentRegistration.id,
          status,
          userName: user.name,
          userEmail: user.email
        })
        : await client.models.Registration.create({
          eventId: event.id,
          userId: user.id,
          userName: user.name,
          userEmail: user.email,
          status
        });
      throwDataErrors(registrationResult.errors);
      requireRecord(registrationResult.data, 'Could not update your registration.');
      for (const item of allInvitations.filter((record) =>
        record.eventId === event.id && record.recipientId === user.id &&
        (status === 'attending' ? record.status !== 'accepted' : record.status !== 'declined')
      )) {
        const invitationUpdate = await client.models.Invitation.update({
          id: item.id,
          status: status === 'attending' ? 'accepted' : 'declined'
        });
        throwDataErrors(invitationUpdate.errors);
        requireRecord(invitationUpdate.data, 'Could not update invitation status.');
      }
      setNotice(status === 'attending'
        ? `Your spot for ${event.title} is reserved.`
        : `You’re marked as not attending ${event.title}.`);
      setAttendanceByEvent((current) => {
        const updated = { ...current };
        delete updated[event.id];
        return updated;
      });
      await loadEvents();
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : 'Could not update your registration.');
    } finally {
      setBusyEvent('');
    }
  }

  async function toggleAttendance(event: EventItem) {
    if (expandedAttendanceEvent === event.id) {
      setExpandedAttendanceEvent('');
      return;
    }
    if (!user) return;
    setExpandedAttendanceEvent(event.id);
    setAttendanceLoadingEvent(event.id);
    setError('');
    try {
      const [eventResult, registrations, allInvitations] = await Promise.all([
        client.models.Event.get({ id: event.id }),
        loadRegistrations(),
        loadAllInvitations()
      ]);
      throwDataErrors(eventResult.errors);
      const eventRecord = requireRecord(eventResult.data, 'Event not found.');
      if (eventRecord.createdById !== user.id) throw new Error('Only the event creator can view the guest list.');
      const guests = new Map<string, EventGuest>();
      for (const item of allInvitations.filter((invitation) =>
        invitation.eventId === event.id && invitation.status !== 'accepted'
      )) {
        guests.set(item.recipientId, {
          id: item.recipientId,
          name: item.recipientName,
          email: item.recipientEmail,
          status: item.status === 'declined' ? 'declined' : 'invited'
        });
      }
      for (const item of registrations.filter((registration) => registration.eventId === event.id)) {
        guests.set(item.userId, {
          id: item.userId,
          name: item.userName,
          email: item.userEmail,
          status: item.status === 'attending' ? 'attending' : 'declined'
        });
      }
      const guestList = [...guests.values()].sort((first, second) => first.name.localeCompare(second.name));
      const statusCounts = guestList.reduce((counts, guest) => {
        counts[guest.status] += 1;
        return counts;
      }, { invited: 0, attending: 0, declined: 0 });
      const attendance: Attendance = {
        capacity: eventRecord.capacity,
        remainingSpots: Math.max(0, eventRecord.capacity - statusCounts.attending),
        attendingCount: statusCounts.attending,
        statusCounts,
        guests: guestList
      };
      setAttendanceByEvent((current) => ({ ...current, [event.id]: attendance }));
    } catch (requestError) {
      setExpandedAttendanceEvent('');
      setError(requestError instanceof Error ? requestError.message : 'Could not load the guest list.');
    } finally {
      setAttendanceLoadingEvent('');
    }
  }

  async function handleSendInvitations(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!inviting || !user) return;
    const emails = [...new Set(String(new FormData(event.currentTarget).get('emails') || '')
      .split(/[\n,;]/).map(normalizeEmail).filter(Boolean))];
    setSubmitting(true);
    setError('');
    try {
      if (emails.length < 1 || emails.length > 100 || emails.some((email) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
        throw new Error('Enter between 1 and 100 valid email addresses.');
      }
      const eventResult = await client.models.Event.get({ id: inviting.id });
      throwDataErrors(eventResult.errors);
      const eventRecord = requireRecord(eventResult.data, 'Event not found.');
      if (eventRecord.createdById !== user.id) throw new Error('Only the event creator can invite guests.');
      const profiles = await loadProfiles();
      const profilesByEmail = new Map(profiles.map((profile) => [normalizeEmail(profile.email), profile] as const));
      const unknownEmails = emails.filter((email) => !profilesByEmail.has(email));
      if (unknownEmails.length) throw new Error(`No registered account found for: ${unknownEmails.join(', ')}`);
      const existingInvitations = await loadAllInvitations();
      const alreadyInvited = new Set(existingInvitations
        .filter((invitation) => invitation.eventId === inviting.id)
        .map((invitation) => invitation.recipientId));
      let sent = 0;
      for (const email of emails) {
        const recipient = profilesByEmail.get(email);
        if (!recipient || recipient.id === user.id || alreadyInvited.has(recipient.id)) continue;
        const invitationResult = await client.models.Invitation.create({
          eventId: inviting.id,
          senderId: user.id,
          senderName: user.name,
          recipientId: recipient.id,
          recipientName: recipient.name,
          recipientEmail: recipient.email,
          status: 'pending'
        });
        throwDataErrors(invitationResult.errors);
        requireRecord(invitationResult.data, 'Could not send an invitation.');
        alreadyInvited.add(recipient.id);
        sent += 1;
      }
      setAttendanceByEvent((current) => {
        const updated = { ...current };
        delete updated[inviting.id];
        return updated;
      });
      setExpandedAttendanceEvent((current) => current === inviting.id ? '' : current);
      setNotice(`${sent} invitation${sent === 1 ? '' : 's'} sent.`);
      setInviting(null);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : 'Could not send invitations.');
    } finally {
      setSubmitting(false);
    }
  }

  async function answerInvitation(invitation: Invitation, answer: 'accept' | 'decline') {
    if (!user) return;
    setBusyEvent(invitation.id);
    setError('');
    try {
      const invitationResult = await client.models.Invitation.get({ id: invitation.id });
      throwDataErrors(invitationResult.errors);
      const invitationRecord = requireRecord(invitationResult.data, 'Invitation not found.');
      if (invitationRecord.recipientId !== user.id) throw new Error('This invitation belongs to another account.');
      if (invitationRecord.status !== 'pending') throw new Error('This invitation has already been answered.');
      if (answer === 'accept') {
        const eventResult = await client.models.Event.get({ id: invitationRecord.eventId });
        throwDataErrors(eventResult.errors);
        const eventRecord = requireRecord(eventResult.data, 'Event not found.');
        if (eventRecord.date < new Date().toISOString().slice(0, 10)) {
          throw new Error('Registration for this event is closed.');
        }
        const registrations = await loadRegistrations();
        const existing = registrations.find((registration) =>
          registration.eventId === invitationRecord.eventId && registration.userId === user.id
        );
        const attendingCount = registrations.filter((registration) =>
          registration.eventId === invitationRecord.eventId && registration.status === 'attending'
        ).length;
        if (existing?.status !== 'attending' && attendingCount >= eventRecord.capacity) {
          throw new Error('This event is full.');
        }
        const registrationResult = existing
          ? await client.models.Registration.update({ id: existing.id, status: 'attending' })
          : await client.models.Registration.create({
            eventId: invitationRecord.eventId,
            userId: user.id,
            userName: user.name,
            userEmail: user.email,
            status: 'attending'
          });
        throwDataErrors(registrationResult.errors);
        requireRecord(registrationResult.data, 'Could not register for this event.');
      }
      const updatedInvitation = await client.models.Invitation.update({
        id: invitationRecord.id,
        status: answer === 'accept' ? 'accepted' : 'declined'
      });
      throwDataErrors(updatedInvitation.errors);
      requireRecord(updatedInvitation.data, 'Could not respond to invitation.');
      setInvitations((current) => current.filter((item) => item.id !== invitation.id));
      setNotice(answer === 'accept' ? `You’re registered for ${invitation.event.title}.` : 'Invitation declined.');
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : 'Could not respond to invitation.');
    } finally {
      setBusyEvent('');
    }
  }

  const pageTitle = page === 'discover'
    ? 'Find your people.'
    : page === 'my-events'
      ? 'Your events.'
      : page === 'invitations'
        ? 'You’re invited.'
        : editing ? 'Make it yours.' : 'Start something.';

  if (!authChecked) {
    return <main className="auth-loading"><span className="loader-mark">●</span><p>LOADING YOUR SPACE</p></main>;
  }

  if (!user) {
    return (
      <main className="auth-shell">
        <div className="auth-brand"><span className="brand-mark">●</span> COMMON / GROUND</div>
        <section className="auth-card">
          <p className="micro-label">A PLACE TO COME TOGETHER</p>
          <h1>{confirmingSignUp ? 'One last step.' : authMode === 'login' ? 'Good to see you.' : 'Come on in.'}</h1>
          <p className="auth-subtitle">
            {confirmingSignUp
              ? `Enter the confirmation code sent to ${confirmationEmail}.`
              : authMode === 'login' ? 'Sign in to find your next thing.' : 'Create an account to host, discover, and join.'}
          </p>
          {error && <p className="message message-error" role="alert">{error}</p>}
          {notice && <p className="message message-success" role="status">{notice}</p>}
          {confirmingSignUp ? (
            <form className="stack-form" onSubmit={handleConfirmationSubmit}>
              <label>Confirmation code<input name="confirmationCode" inputMode="numeric" autoComplete="one-time-code" required /></label>
              <button className="button button-primary button-wide" disabled={submitting} type="submit">
                {submitting ? 'ONE MOMENT…' : 'VERIFY ACCOUNT'} <span>↗</span>
              </button>
              <button className="text-button" type="button" onClick={() => {
                setConfirmingSignUp(false);
                setConfirmationPassword('');
                setNotice('');
                setError('');
              }}>BACK TO SIGN IN</button>
            </form>
          ) : (
            <>
              <form className="stack-form" onSubmit={handleAuthSubmit}>
                {authMode === 'register' && (
                  <label>Your name<input name="name" autoComplete="name" placeholder="How should we call you?" maxLength={80} required /></label>
                )}
                <label>Email address<input name="email" type="email" autoComplete="email" placeholder="you@example.com" maxLength={254} required /></label>
                <label>Password<input name="password" type="password" autoComplete={authMode === 'register' ? 'new-password' : 'current-password'} minLength={authMode === 'register' ? 10 : 1} maxLength={128} placeholder={authMode === 'register' ? 'At least 10 characters' : 'Your password'} required /></label>
                <button className="button button-primary button-wide" disabled={submitting} type="submit">{submitting ? 'ONE MOMENT…' : authMode === 'login' ? 'SIGN IN' : 'CREATE ACCOUNT'} <span>↗</span></button>
              </form>
              <p className="auth-switch">
                {authMode === 'login' ? 'New around here?' : 'Already have an account?'}
                {' '}<button type="button" onClick={() => { setAuthMode(authMode === 'login' ? 'register' : 'login'); setError(''); setNotice(''); }}>
                  {authMode === 'login' ? 'Create an account' : 'Sign in'}
                </button>
              </p>
              <p className="auth-privacy">Your account is managed securely by Amazon Cognito. Your profile keeps your events and registrations together.</p>
            </>
          )}
        </section>
        <span className="auth-orbit orbit-a" /><span className="auth-orbit orbit-b" />
      </main>
    );
  }

  return (
    <main className="app-shell">
      <header className="topbar">
        <button className="wordmark" type="button" onClick={() => { setPage('discover'); setNotice(''); }}>
          <span className="brand-mark">●</span><span>COMMON<span className="slash">/</span>GROUND</span>
        </button>
        <nav className="main-nav" aria-label="Main navigation">
          {([
            ['discover', 'DISCOVER'],
            ['my-events', 'MY EVENTS'],
            ['invitations', 'INVITATIONS']
          ] as const).map(([destination, label]) => (
            <button
              key={destination}
              className={page === destination ? 'nav-link active' : 'nav-link'}
              type="button"
              onClick={() => { setPage(destination); setEditing(null); setInviting(null); setError(''); setNotice(''); }}
            >
              {label}{destination === 'invitations' && <span className="nav-dot" />}
            </button>
          ))}
        </nav>
        <div className="user-menu">
          <span className="user-avatar">{user.name.slice(0, 1).toUpperCase()}</span>
          <span className="user-name">{user.name}</span>
          <button className="signout-button" type="button" onClick={() => void handleSignOut()}>SIGN OUT</button>
        </div>
      </header>

      <section className="page-intro">
        <div>
          <p className="micro-label">IN REAL LIFE, TOGETHER</p>
          <h1>{pageTitle}</h1>
          <p className="intro-subtitle">
            {page === 'discover' && 'Find a room, a reason, a new connection.'}
            {page === 'my-events' && 'The things you bring to life, all in one place.'}
            {page === 'invitations' && 'A little note from someone who thought of you.'}
            {page === 'create' && 'Good things start with a date on the calendar.'}
          </p>
        </div>
        <div className="intro-art" aria-hidden="true"><span /><i /><b>◎</b></div>
        {page !== 'create' && page !== 'invitations' && (
          <button className="button button-primary intro-create" type="button" onClick={() => { setEditing(null); setPage('create'); setError(''); }}>
            <span>＋</span> CREATE EVENT
          </button>
        )}
      </section>

      <div className="page-rule"><span>FIELD NOTES / 01</span><span>LOCAL EVENTS, REAL PEOPLE</span></div>

      <div className="workspace">
        <section className="main-column">
          {page === 'discover' && (
            <div className="list-heading">
              <div><p className="micro-label">OPEN INVITATION</p><h2>On the calendar<span className="red-dot">.</span></h2></div>
              <form className="search-box" onSubmit={(event) => { event.preventDefault(); setQuery(searchInput.trim()); }}>
                <span aria-hidden="true">⌕</span>
                <input aria-label="Search events" placeholder="SEARCH EVENTS" value={searchInput} onChange={(event) => setSearchInput(event.target.value)} />
                {query && <button type="button" aria-label="Clear search" onClick={() => { setSearchInput(''); setQuery(''); }}>×</button>}
              </form>
            </div>
          )}
          {page === 'my-events' && (
            <div className="list-heading">
              <div><p className="micro-label">YOUR FOOTPRINT</p><h2>{eventScope === 'hosted' ? 'Made by you' : 'You’re going'}<span className="red-dot">.</span></h2></div>
              <div className="segmented">
                <button className={eventScope === 'hosted' ? 'selected' : ''} onClick={() => setEventScope('hosted')} type="button">HOSTED</button>
                <button className={eventScope === 'attending' ? 'selected' : ''} onClick={() => setEventScope('attending')} type="button">ATTENDING</button>
              </div>
            </div>
          )}
          {page === 'invitations' && (
            <div className="list-heading">
              <div><p className="micro-label">ON YOUR DOORSTEP</p><h2>Your invitations<span className="red-dot">.</span></h2></div>
            </div>
          )}

          {error && <div className="message message-error" role="alert"><span>{error}</span><button className="text-button" type="button" onClick={() => { setError(''); if (page === 'invitations') void loadInvitations(); else void loadEvents(); }}>RETRY</button></div>}
          {notice && <p className="message message-success" role="status">{notice}</p>}

          {page === 'create' && (
            <section className="editor-card">
              <div className="editor-heading"><p className="micro-label">{editing ? 'EVENT SETTINGS' : 'MAKE THE FIRST MOVE'}</p><h2>{editing ? 'Edit event' : 'Create an event'}</h2><p>Bring the details. We’ll bring the people.</p></div>
              <form className="event-form" onSubmit={handleEventSubmit}>
                <label>EVENT NAME<input name="title" defaultValue={editing?.title || ''} placeholder="A night under the open sky" maxLength={120} required /></label>
                <div className="form-row">
                  <label>DATE<input name="date" type="date" defaultValue={editing?.date || ''} required /></label>
                  <label>CAPACITY<input name="capacity" type="number" min={0} max={100000} step={1} defaultValue={editing !== null ? editing.capacity : ''} required /></label>
                </div>
                <label>LOCATION<input name="location" defaultValue={editing?.location || ''} placeholder="Street, venue, or landmark" maxLength={200} required /></label>
                <label>MAP / DIRECTIONS LINK <span className="field-optional">OPTIONAL</span><input name="guidanceUrl" type="url" defaultValue={editing?.guidanceUrl || ''} placeholder="https://maps.example.com/…" /></label>
                <div className="form-row">
                  <label>PRICE (USD) <span className="field-optional">OPTIONAL · INFO ONLY</span><input name="price" type="number" min="0" max="10000" step="0.01" defaultValue={editing ? (editing.priceCents / 100).toFixed(2) : '0'} /></label>
                  <div className="price-note">NO PAYMENTS COLLECTED<br />PRICE SHOWN TO GUESTS</div>
                </div>
                <label>THE DETAILS <span className="field-optional">OPTIONAL</span><textarea name="description" rows={4} defaultValue={editing?.description || ''} maxLength={1000} placeholder="A few words about what to expect…" /></label>
                {!editing && <label>INVITE USERS BY EMAIL <span className="field-optional">OPTIONAL · EXISTING ACCOUNTS</span><textarea name="inviteEmails" rows={3} placeholder="alex@example.com&#10;sam@example.com" /></label>}
                <label style={{ display: 'flex', alignItems: 'center', gap: '0.625rem', cursor: 'pointer', whiteSpace: 'nowrap', userSelect: 'none', margin: '0.5rem 0 1rem 0' }}>
                  <input name="inviteOnly" type="checkbox" defaultChecked={editing?.inviteOnly || false} style={{ width: 'auto', margin: 0, cursor: 'pointer' }} />
                  <span style={{ fontSize: '0.9rem', fontWeight: 500 }}>Only by invite</span>
                </label>
                <div className="form-footer">
                  <button className="button button-primary" disabled={submitting} type="submit">{submitting ? 'SAVING…' : editing ? 'SAVE CHANGES' : 'PUBLISH EVENT'} <span>↗</span></button>
                  <button className="button button-quiet" type="button" onClick={() => { setEditing(null); setPage('my-events'); }}>CANCEL</button>
                </div>
              </form>
            </section>
          )}

          {(page === 'discover' || page === 'my-events') && (
            loading ? (
              <div className="loading-row"><span className="loader-mark">●</span> LOADING THE GUEST LIST</div>
            ) : events.length === 0 ? (
              <div className="empty-state">
                <span className="empty-symbol">◎</span>
                <h3>{page === 'my-events' ? 'Nothing on your list yet.' : 'A quiet moment.'}</h3>
                <p>{page === 'my-events' ? 'Create an event, or explore what others are hosting.' : 'Try another search, or check back soon for new gatherings.'}</p>
                <button className="button button-light" type="button" onClick={() => setPage(page === 'my-events' ? 'create' : 'discover')}>
                  {page === 'my-events' ? 'CREATE YOUR FIRST EVENT' : 'CLEAR YOUR SEARCH'}
                </button>
              </div>
            ) : (
              <div className="event-list">
                {events.map((event) => (
                  <EventCard
                    key={event.id}
                    event={event}
                    currentUser={user}
                    page={page}
                    onRsvp={(item, status) => void handleRsvp(item, status)}
                    onEdit={(item) => { setEditing(item); setPage('create'); }}
                    onInvite={setInviting}
                    busy={busyEvent === event.id}
                    attendance={attendanceByEvent[event.id]}
                    attendanceLoading={attendanceLoadingEvent === event.id}
                    attendanceExpanded={expandedAttendanceEvent === event.id}
                    onToggleAttendance={(item) => void toggleAttendance(item)}
                  />
                ))}
              </div>
            )
          )}

          {page === 'invitations' && (
            loading ? (
              <div className="loading-row"><span className="loader-mark">●</span> CHECKING THE POST</div>
            ) : invitations.length === 0 ? (
              <div className="empty-state"><span className="empty-symbol">◎</span><h3>No new invitations.</h3><p>When someone saves you a seat, you’ll find it here.</p></div>
            ) : (
              <div className="invitation-list">
                {invitations.map((invitation) => (
                  <article className="invitation-card" key={invitation.id}>
                    <p className="micro-label">A NOTE FROM {invitation.sender.name.toUpperCase()}</p>
                    <h3>{invitation.event.title}</h3>
                    <p>{formatDate(invitation.event.date, { weekday: 'long', month: 'long', day: 'numeric' })} · {invitation.event.location}</p>
                    <p className="invitation-price">{formatPrice(invitation.event.priceCents)} <span>· {invitation.event.remainingSpots} spots left</span></p>
                    <div className="form-footer">
                      <button className="button button-primary" type="button" disabled={busyEvent === invitation.id} onClick={() => void answerInvitation(invitation, 'accept')}>ACCEPT INVITE ↗</button>
                      <button className="button button-quiet" type="button" disabled={busyEvent === invitation.id} onClick={() => void answerInvitation(invitation, 'decline')}>DECLINE</button>
                    </div>
                  </article>
                ))}
              </div>
            )
          )}
        </section>

        <aside className="side-column">
          <div className="side-stamp"><span>●</span><span>NO FEED.<br />NO FOMO.<br />JUST PEOPLE.</span><i>◎</i></div>
          <div className="side-note"><p className="micro-label">THE SMALL PRINT</p><p>Events with a price are listed for planning. Payment isn’t collected through this demo.</p></div>
          <button className="side-create" type="button" onClick={() => { setEditing(null); setPage('create'); }}>HAVE AN IDEA?<br /><strong>PUT IT OUT THERE <span>↗</span></strong></button>
        </aside>
      </div>

      <footer className="site-footer"><span>COMMON/GROUND © 2026</span><span>BUILT FOR GETTING TOGETHER</span><span>GOOD THINGS HAPPEN OFFLINE <i>●</i></span></footer>

      {inviting !== null && (
        <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setInviting(null); }}>
          <section className="modal-card" role="dialog" aria-modal="true" aria-labelledby="invite-heading">
            <button className="modal-close" aria-label="Close invitation dialog" type="button" onClick={() => setInviting(null)}>×</button>
            <p className="micro-label">PASS IT ALONG</p><h2 id="invite-heading">Invite someone in.</h2>
            <p>Send {inviting.title} to people with an account. Separate email addresses with commas or new lines.</p>
            <form className="event-form" onSubmit={(event) => void handleSendInvitations(event)}>
              <label>ACCOUNT EMAILS<textarea name="emails" rows={4} placeholder="friend@example.com&#10;another@example.com" required /></label>
              <button className="button button-primary" disabled={submitting} type="submit">{submitting ? 'SENDING…' : 'SEND INVITATIONS ↗'}</button>
            </form>
          </section>
        </div>
      )}
    </main>
  );
}