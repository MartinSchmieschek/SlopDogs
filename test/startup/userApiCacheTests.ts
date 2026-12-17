/**
 * UserApiCache: nutzerabhaengige API-Antworten der Kennel-Liste (Liste, Kennel, Bewertung, Favorit, /auth/me, /api/kennel-list).
 *
 * 1. Angemeldet (Sitzung, Bearer, lokal): `private, no-cache`, nie public, `Vary: Cookie, Authorization`.
 * 2. Anonym: 200 auf Liste/Kennel/Bewertung kurz im Browser (`private, max-age=30`); Fehler, /auth/me und /api/kennel-list
 *    nur revalidiert; ein `no-store` des Handlers bleibt; ein Vary der CORS-Schicht (Origin) bleibt.
 * 3. Andere Routen (Lauf, Export) bleiben unberuehrt.
 * 4. Die montierte App: die Middleware steht hinter der Sitzung und vor jeder /api-Route.
 */
import express from 'express';
import { CorsHeaders } from '../../server-app/CorsHeaders';
import { UserApiCache } from '../../server-app/UserApiCache';
import { KennelListIch } from '../../server-app/KennelListIch';
import type { AuthCtx } from '../../mcp/auth/middleware';
import { MiniHttp, type MiniReply } from './miniHttp';
import type { TestResultSink } from './packageCandidates';

interface StackLayer {
    handle?: { name?: string };
    route?: { path?: unknown };
}

export class UserApiCacheTests {
    constructor(private readonly addResult: TestResultSink) {}

    async run(app: unknown): Promise<void> {
        await this.check('UserApiCache: angemeldet private no-cache + Vary, anonym kurz, Fehler und Sitzung nur revalidiert', () =>
            this.ruleCases(),
        );
        await this.check(
            'KennelListIch: ich/ichListe im Umschlag von /api/kennels — anonym null, angemeldet ohne Mail, lokal, Fehler ohne 500',
            () => this.ichCases(),
        );
        await this.check('UserApiCache: im gebooteten Server hinter der Sitzung, vor den /api-Routen', () => this.appCases(app));
    }

    private async check(name: string, cases: () => Promise<void>): Promise<void> {
        try {
            await cases();
            this.addResult(name, true);
        } catch (error) {
            this.addResult(name, false, String(error));
        }
    }

    private async ruleCases(): Promise<void> {
        // Nira C6: Express routet ohne Gross/Klein — die Regel auch.
        for (const path of ['/API/Kennels', '/api/KENNELS/x', '/Auth/Me', '/api/Kennel-List'])
            if (!UserApiCache.matches(path)) throw new Error(`Schreibweise ${path} faellt durch die Regel`);
        // Nira C1: nie ein nacktes no-cache.
        if (!UserApiCache.REVALIDATE.startsWith('private')) throw new Error(`REVALIDATE ohne private: ${UserApiCache.REVALIDATE}`);
        const app = express();
        app.use(new CorsHeaders(() => 'https://example.test').middleware());
        app.use(MiniHttp.identity());
        app.use(UserApiCache.middleware());
        app.get('/api/kennels', (_req, res) => {
            res.json([{ id: 'a' }]);
        });
        app.get('/api/kennels/:id', (req, res) => {
            if (req.params.id === 'missing') res.status(404).json({ error: 'not_found' });
            else res.json({ id: req.params.id });
        });
        app.get('/api/kennels/:id/rating', (_req, res) => {
            res.json({ score: 4 });
        });
        app.put('/api/kennels/:id/favorite', (_req, res) => {
            res.json({ favorite: true });
        });
        app.get('/api/kennels/:id/run', (_req, res) => {
            res.json({ ran: true });
        });
        app.get('/auth/me', (req, res) => {
            if (req.ctx?.user) res.json({ authenticated: true });
            else res.status(401).json({ authenticated: false });
        });
        app.get('/api/kennel-list', (_req, res) => {
            res.setHeader('Cache-Control', 'no-store');
            res.json({ active: true });
        });

        const server = await MiniHttp.start(app);
        try {
            const user = (via: string): Record<string, string> => ({ [MiniHttp.USER]: 'URU', [MiniHttp.VIA]: via });
            const origin = { origin: 'https://example.test' };
            const expect = async (label: string, method: string, path: string, want: string, headers: Record<string, string> = {}) => {
                const reply = await server.request(method, path, headers, method === 'PUT' ? {} : undefined);
                UserApiCacheTests.expectHeaders(reply, label, want, true);
            };
            for (const via of ['session', 'bearer', 'local']) {
                for (const path of ['/api/kennels', '/api/kennels/a', '/api/kennels/a/rating', '/auth/me']) {
                    await expect(`angemeldet (${via}) ${path}`, 'GET', path, UserApiCache.SIGNED_IN, { ...user(via), ...origin });
                }
                await expect(`angemeldet (${via}) PUT favorite`, 'PUT', '/api/kennels/a/favorite', UserApiCache.SIGNED_IN, user(via));
            }
            await expect('Dev-Super-User Liste', 'GET', '/api/kennels', UserApiCache.SIGNED_IN, { [MiniHttp.SUPER]: '1' });
            await expect('anonym Liste', 'GET', '/api/kennels', UserApiCache.ANONYMOUS, origin);
            const erst = await server.request('GET', '/api/kennels/a');
            const etag = String(erst.headers.etag ?? '');
            const wieder = await server.request('GET', '/api/kennels/a', { 'if-none-match': etag });
            if (wieder.status !== 304 || wieder.headers['cache-control'] !== UserApiCache.ANONYMOUS)
                throw new Error(`anonym 304: ${wieder.status} ${String(wieder.headers['cache-control'])}`);
            await expect('anonym Kennel', 'GET', '/api/kennels/a', UserApiCache.ANONYMOUS);
            await expect('anonym Bewertung', 'GET', '/api/kennels/a/rating', UserApiCache.ANONYMOUS);
            await expect('anonym 404', 'GET', '/api/kennels/missing', UserApiCache.REVALIDATE);
            await expect('anonym /auth/me 401', 'GET', '/auth/me', UserApiCache.REVALIDATE);
            await expect('no-store bleibt', 'GET', '/api/kennel-list', 'no-store');
            await expect('no-store bleibt angemeldet', 'GET', '/api/kennel-list', 'no-store', user('session'));
            const run = await server.request('GET', '/api/kennels/a/run', user('session'));
            if (run.headers['cache-control'] !== undefined || /cookie/i.test(String(run.headers.vary ?? '')))
                throw new Error(`Lauf beruehrt: ${String(run.headers['cache-control'])} / ${String(run.headers.vary)}`);
            const withOrigin = await server.request('GET', '/api/kennels', origin);
            if (!/\borigin\b/i.test(String(withOrigin.headers.vary ?? '')))
                throw new Error(`Vary Origin verloren: ${String(withOrigin.headers.vary)}`);
        } finally {
            await server.close();
        }
    }

    private async ichCases(): Promise<void> {
        const ich = new KennelListIch({ ownListOf: async (ctx) => (ctx?.user?.id === 'URL' ? 'meine-liste' : null) });
        const same = (label: string, got: unknown, want: unknown) => {
            if (JSON.stringify(got) !== JSON.stringify(want))
                throw new Error(`${label}: ${JSON.stringify(got)} (erwartet ${JSON.stringify(want)})`);
        };
        const user = (id: string, via: AuthCtx['via'] = 'session'): AuthCtx => ({
            user: { id, email: `${id.toLowerCase()}@test.invalid`, name: `Name ${id}` },
            isSuperUser: false,
            via,
        });
        same('anonym', await ich.of({ user: null, isSuperUser: false }), { ich: null, ichListe: null });
        same('ohne Kontext', await ich.of(undefined), { ich: null, ichListe: null });
        same('Super-User ohne Nutzer', await ich.of({ user: null, isSuperUser: true }), { ich: null, ichListe: null });
        const signedIn = await ich.of(user('URA'));
        // Nira C5: nur id und Name — kein Bild, keine Mail.
        same('angemeldet', signedIn, { ich: { id: 'URA', name: 'Name URA' }, ichListe: null });
        if (JSON.stringify(signedIn).includes('@')) throw new Error('Mail im Umschlag');
        same('eigene Liste', (await ich.of(user('URL', 'bearer'))).ichListe, 'meine-liste');
        same('lokal', await ich.of(user('URL', 'local')), { ich: { lokal: true }, ichListe: 'meine-liste' });
        const broken = new KennelListIch({
            ownListOf: async () => {
                throw new Error('UserPage weg');
            },
        });
        same('Listen-Fehler', (await broken.of(user('URB'))).ichListe, null);
    }

    /** Im gebooteten Server: hinter der Sitzung, vor jeder /api-Route. */
    private async appCases(app: unknown): Promise<void> {
        const typed = app as { router?: { stack?: StackLayer[] }; _router?: { stack?: StackLayer[] } } | null;
        const stack: StackLayer[] = typed?.router?.stack ?? typed?._router?.stack ?? [];
        const own = stack.findIndex((layer) => layer.handle?.name === 'userApiCache');
        const session = stack.findIndex((layer) => layer.handle?.name === 'session');
        const firstApi = stack.findIndex((layer) => typeof layer.route?.path === 'string' && /^\/api\//.test(layer.route.path));
        if (own < 0) throw new Error('UserApiCache nicht montiert');
        if (session < 0 || own < session) throw new Error(`UserApiCache (${own}) vor der Sitzung (${session})`);
        if (firstApi >= 0 && own > firstApi) throw new Error(`UserApiCache (${own}) hinter der ersten /api-Route (${firstApi})`);
    }

    private static expectHeaders(reply: MiniReply, label: string, want: string, vary: boolean): void {
        const cc = String(reply.headers['cache-control'] ?? '');
        if (cc !== want) throw new Error(`${label}: ${reply.status} Cache-Control=${cc} (erwartet ${want})`);
        if (/\bpublic\b/i.test(cc)) throw new Error(`${label}: public`);
        const fields = String(reply.headers.vary ?? '')
            .split(',')
            .map((f) => f.trim().toLowerCase());
        if (vary && (!fields.includes('cookie') || !fields.includes('authorization')))
            throw new Error(`${label}: Vary=${String(reply.headers.vary)}`);
    }
}
