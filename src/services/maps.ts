// =============================================================================
// services/maps.ts — Proxy do Google Maps (a chave fica no SERVIDOR)
// -----------------------------------------------------------------------------
// Routes API (computeRoutes): rotas alternativas + distância + tempo + PEDÁGIO.
// A chave nunca vai para o app; o frontend chama /api/maps/routes.
// =============================================================================

export interface RouteOption {
    distanceKm: number;
    durationMin: number;
    tollBRL: number | null;
    coordinates: { latitude: number; longitude: number }[];
}

export async function computeRoutes(
    oLat: number,
    oLon: number,
    dLat: number,
    dLon: number,
): Promise<RouteOption[]> {
    const key = process.env.GOOGLE_MAPS_API_KEY;
    if (!key) {
        throw { status: 500, message: 'GOOGLE_MAPS_API_KEY não configurada no servidor.' };
    }

    const resp = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'X-Goog-Api-Key': key,
            'X-Goog-FieldMask':
                'routes.distanceMeters,routes.duration,routes.polyline.geoJsonLinestring,routes.travelAdvisory.tollInfo',
        },
        body: JSON.stringify({
            origin: { location: { latLng: { latitude: oLat, longitude: oLon } } },
            destination: { location: { latLng: { latitude: dLat, longitude: dLon } } },
            travelMode: 'DRIVE',
            computeAlternativeRoutes: true,
            extraComputations: ['TOLLS'],
            polylineEncoding: 'GEO_JSON_LINESTRING',
        }),
    });

    if (!resp.ok) {
        const detail = await resp.text();
        console.error('Google Routes erro:', resp.status, detail);
        throw { status: 502, message: 'Não foi possível calcular as rotas (Google).' };
    }

    const json: any = await resp.json();
    const routes: any[] = Array.isArray(json.routes) ? json.routes : [];

    return routes.map((r) => {
        const coords: [number, number][] = r.polyline?.geoJsonLinestring?.coordinates ?? [];
        const price = r.travelAdvisory?.tollInfo?.estimatedPrice?.[0];
        const tollBRL = price ? parseFloat(price.units ?? '0') + (price.nanos ?? 0) / 1e9 : null;
        return {
            distanceKm: (r.distanceMeters ?? 0) / 1000,
            durationMin: Math.round(parseInt(String(r.duration ?? '0'), 10) / 60),
            tollBRL,
            // GeoJSON vem como [lon, lat]; convertendo para {latitude, longitude}
            coordinates: coords.map(([lon, lat]) => ({ latitude: lat, longitude: lon })),
        };
    });
}

// Autocomplete de endereços (Google Places API New)
// Distância (km) da rota principal entre dois endereços em texto.
// Usada pela integração WhatsApp, onde o passageiro digita os endereços.
// Retorna null se não houver chave, se o Google falhar ou não achar rota.
export async function distanceByAddress(origem: string, destino: string): Promise<number | null> {
    return (await routeByAddress(origem, destino))?.distanceKm ?? null;
}

// Rota principal entre dois endereços em texto: km, minutos e pedágio estimado (R$).
// Usada pelo WhatsApp (distância) e pela calculadora do orçamento (pedágio).
// Retorna null se não houver chave, se o Google falhar ou não achar rota.
export async function routeByAddress(origem: string, destino: string): Promise<{ distanceKm: number; durationMin: number; tollBRL: number | null } | null> {
    const key = process.env.GOOGLE_MAPS_API_KEY;
    if (!key) return null;
    try {
        const resp = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Goog-Api-Key': key,
                'X-Goog-FieldMask': 'routes.distanceMeters,routes.duration,routes.travelAdvisory.tollInfo',
            },
            body: JSON.stringify({
                origin: { address: origem },
                destination: { address: destino },
                travelMode: 'DRIVE',
                extraComputations: ['TOLLS'],
                languageCode: 'pt-BR',
                regionCode: 'BR',
            }),
            signal: AbortSignal.timeout(15000), // folga para rotas longas (centenas de km)
        });
        if (!resp.ok) {
            console.error('Google Routes (endereço) erro:', resp.status, (await resp.text().catch(() => '')).slice(0, 300));
            return null;
        }
        const json: any = await resp.json();
        const r = json.routes?.[0];
        if (!r?.distanceMeters) return null;
        const price = r.travelAdvisory?.tollInfo?.estimatedPrice?.[0];
        return {
            distanceKm: Math.round(r.distanceMeters / 10) / 100,
            durationMin: Math.round(parseInt(String(r.duration ?? '0'), 10) / 60),
            // Sem tollInfo = rota sem pedágio (0); tollInfo sem preço = tem pedágio, valor desconhecido (null).
            tollBRL: price ? Math.round((parseFloat(price.units ?? '0') + (price.nanos ?? 0) / 1e9) * 100) / 100 : (r.travelAdvisory?.tollInfo ? null : 0),
        };
    } catch (err) {
        console.error('Google Routes (endereço) falhou:', err);
        return null;
    }
}

// Erro do Google: registra o motivo no log (sem a chave) e devolve 502 para o
// app avisar o usuário. Antes a busca falhava em silêncio e parecia "sem resultados".
async function googleFailure(api: string, resp: Response, message: string): Promise<never> {
    const detail = (await resp.text().catch(() => '')).slice(0, 300);
    console.error(`Google ${api} erro ${resp.status}:`, detail);
    throw { status: 502, message };
}

export interface AddressSuggestion {
    placeId: string;
    description: string;
    mainText: string; // ex.: "Rua Pedro de Toledo, 1000"
    secondaryText: string; // ex.: "Jardim Dom Bosco, Indaiatuba - SP, Brasil"
}

export async function autocomplete(query: string): Promise<AddressSuggestion[]> {
    const key = process.env.GOOGLE_MAPS_API_KEY;
    if (!key) return [];

    const resp = await fetch('https://places.googleapis.com/v1/places:autocomplete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': key },
        body: JSON.stringify({ input: query, includedRegionCodes: ['br'], languageCode: 'pt-BR' }),
    });
    if (!resp.ok) await googleFailure('Places autocomplete', resp, 'A busca de endereços está indisponível no momento.');

    const json: any = await resp.json();
    const suggestions: any[] = Array.isArray(json.suggestions) ? json.suggestions : [];
    return suggestions
        .filter((s) => s.placePrediction)
        .map((s) => {
            const p = s.placePrediction;
            const description = p.text?.text ?? '';
            return {
                placeId: p.placeId,
                description,
                mainText: p.structuredFormat?.mainText?.text ?? description,
                secondaryText: p.structuredFormat?.secondaryText?.text ?? '',
            };
        });
}

// Detalhes de um lugar (coordenadas) pelo placeId
export async function placeDetails(placeId: string): Promise<{ lat: number; lon: number; displayName: string } | null> {
    const key = process.env.GOOGLE_MAPS_API_KEY;
    if (!key) return null;

    const resp = await fetch(`https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}`, {
        headers: { 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': 'location,formattedAddress,displayName' },
    });
    if (resp.status === 404) return null;
    if (!resp.ok) await googleFailure('Places details', resp, 'Não foi possível consultar o endereço no momento.');

    const json: any = await resp.json();
    if (!json.location) return null;
    return {
        lat: json.location.latitude,
        lon: json.location.longitude,
        displayName: json.formattedAddress ?? json.displayName?.text ?? '',
    };
}
