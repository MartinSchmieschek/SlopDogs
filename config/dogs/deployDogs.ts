/**
 * Base-Dogs und Pacts des Betriebs (production, integration) — die Liste der Default-Config (config/default.config.ts).
 * Nur Pakete, die Seeds, StartupTest und die Kennels in der DB brauchen: was hier fehlt, wird nicht importiert (RAM).
 * Bis 0.3.x: server-registries/slimDeployRegistry.ts. Volle Liste: config/dogs/allDogs.ts.
 */
import {
    QueryRetriever,
    BodyRetriever,
    WebSocketChannelRetriever,
    ChannelLiveSnippetRetriever,
} from '@martinschmieschek/slopdogs-core/runtime';
import {
    RandomRecipesRetriever,
    RandomEveryThingRetriever,
    CountryFlagBlackLab,
    DishFlagBlackLab,
} from '@martinschmieschek/slopdogs-dogs-demo';
import { TalkingDog, LayoutInputPact } from '@martinschmieschek/slopdogs-dogs-talking';
import { WarframeAlertsRetriever } from '@martinschmieschek/slopdogs-dogs-warframe';
import {
    BloodhoundIsochroneRetriever,
    OsmLandmarksRetriever,
    BloodhoundIsochronePact,
    NearbyLandmarksPact,
    TrailRetriever,
    TrailQueryPact,
} from '@martinschmieschek/slopdogs-dogs-geo';
import { PublicTransportRetriever, PublicTransportQueryPact } from '@martinschmieschek/slopdogs-dogs-public-transport';
import { WeatherRetriever, WeatherQueryPact } from '@martinschmieschek/slopdogs-dogs-weather';
import { AirQualityRetriever, AirQualityQueryPact } from '@martinschmieschek/slopdogs-dogs-air-quality';
import { GeocodingRetriever, GeocodingQueryPact, ElevationRetriever, ElevationQueryPact } from '@martinschmieschek/slopdogs-dogs-geocoding';
import { WikiNearbyRetriever, WikiNearbyQueryPact } from '@martinschmieschek/slopdogs-dogs-wikipedia';
import { SunRetriever, SunQueryPact } from '@martinschmieschek/slopdogs-dogs-sun';
import {
    SolarRadiationRetriever,
    SolarRadiationQueryPact,
    SolarRadiationHistoryRetriever,
    SolarRadiationHistoryQueryPact,
    SatelliteRadiationRetriever,
    SatelliteRadiationQueryPact,
} from '@martinschmieschek/slopdogs-dogs-solar';
import { WindProfileRetriever, WindProfileQueryPact } from '@martinschmieschek/slopdogs-dogs-wind';
import {
    SoilRetriever,
    SoilQueryPact,
    EvapotranspirationRetriever,
    EvapotranspirationQueryPact,
} from '@martinschmieschek/slopdogs-dogs-soil';
import { SnowRetriever, SnowQueryPact } from '@martinschmieschek/slopdogs-dogs-snow';
import { HumidityRetriever, HumidityQueryPact } from '@martinschmieschek/slopdogs-dogs-humidity';
import { RainRadarRetriever, RainRadarQueryPact } from '@martinschmieschek/slopdogs-dogs-rain-radar';
import {
    DriveDateienRetriever,
    DriveDateienQueryPact,
    DriveDateiAusgabeRetriever,
    DriveAblageRetriever,
    DriveAblagePact,
} from '@martinschmieschek/slopdogs-dogs-drive';
import {
    TelegramNachricht,
    TelegramEingang,
    TelegramDatei,
    TelegramNachrichtPact,
    TelegramEingangPact,
    TelegramDateiPact,
} from '@martinschmieschek/slopdogs-dogs-telegram';
import { GeminiStatus } from '@martinschmieschek/slopdogs-dogs-gemini';
import { KennelShell } from '@martinschmieschek/slopdogs-dogs-shell';
import { ProjektDog, ProjektBeispiel, ProjektAnfragePact } from '@martinschmieschek/slopdogs-dogs-projekt';
import { ThunderstormRetriever, ThunderstormQueryPact } from '@martinschmieschek/slopdogs-dogs-storm';
import { SpeciesRetriever, BiodiversityQueryPact } from '@martinschmieschek/slopdogs-dogs-biodiversity';
import { BirdRetriever, BirdQueryPact } from '@martinschmieschek/slopdogs-dogs-birds';
import { PhenologyRetriever, PhenologyQueryPact } from '@martinschmieschek/slopdogs-dogs-phenology';
import { WebcamRetriever, WebcamQueryPact } from '@martinschmieschek/slopdogs-dogs-webcams';
import { RegionalNewsRetriever, RegionalNewsQueryPact } from '@martinschmieschek/slopdogs-dogs-regional-news';
import { TransitTripRetriever, TransitTripQueryPact } from '@martinschmieschek/slopdogs-dogs-transit-trips';

export const allBaseDogClasses = [
    TalkingDog,
    RandomRecipesRetriever,
    CountryFlagBlackLab,
    DishFlagBlackLab,
    RandomEveryThingRetriever,
    QueryRetriever,
    BodyRetriever,
    WarframeAlertsRetriever,
    BloodhoundIsochroneRetriever,
    OsmLandmarksRetriever,
    PublicTransportRetriever,
    WeatherRetriever,
    AirQualityRetriever,
    GeocodingRetriever,
    WikiNearbyRetriever,
    SunRetriever,
    SolarRadiationRetriever,
    SolarRadiationHistoryRetriever,
    SatelliteRadiationRetriever,
    WindProfileRetriever,
    SoilRetriever,
    EvapotranspirationRetriever,
    SnowRetriever,
    HumidityRetriever,
    RainRadarRetriever,
    DriveDateienRetriever,
    DriveDateiAusgabeRetriever,
    DriveAblageRetriever,
    TelegramNachricht,
    TelegramEingang,
    TelegramDatei,
    GeminiStatus,
    KennelShell,
    ProjektDog,
    ProjektBeispiel,
    ThunderstormRetriever,
    SpeciesRetriever,
    BirdRetriever,
    PhenologyRetriever,
    WebcamRetriever,
    RegionalNewsRetriever,
    TransitTripRetriever,
    ElevationRetriever,
    TrailRetriever,
    WebSocketChannelRetriever,
    ChannelLiveSnippetRetriever,
] as const;

export const allPacts = [
    LayoutInputPact,
    BloodhoundIsochronePact,
    NearbyLandmarksPact,
    PublicTransportQueryPact,
    WeatherQueryPact,
    AirQualityQueryPact,
    GeocodingQueryPact,
    WikiNearbyQueryPact,
    SunQueryPact,
    SolarRadiationQueryPact,
    SolarRadiationHistoryQueryPact,
    SatelliteRadiationQueryPact,
    WindProfileQueryPact,
    SoilQueryPact,
    EvapotranspirationQueryPact,
    SnowQueryPact,
    HumidityQueryPact,
    RainRadarQueryPact,
    DriveDateienQueryPact,
    DriveAblagePact,
    TelegramNachrichtPact,
    TelegramEingangPact,
    TelegramDateiPact,
    ProjektAnfragePact,
    ThunderstormQueryPact,
    BiodiversityQueryPact,
    BirdQueryPact,
    PhenologyQueryPact,
    WebcamQueryPact,
    RegionalNewsQueryPact,
    TransitTripQueryPact,
    ElevationQueryPact,
    TrailQueryPact,
] as const;

/** Registrierte Kurznamen (constructor.name) — z. B. Abgleich mit `BASE_DOG_PREFIX + '…'` in seed-data. */
export const SLIM_DEPLOY_BASE_DOG_NAMES: readonly string[] = [
    ...allBaseDogClasses.map((C) => C.name),
    ...allPacts.map((C) => C.name),
] as const;

/** @deprecated Alias — nutze `SLIM_DEPLOY_BASE_DOG_NAMES`. */
export const INTEGRATION_BASE_DOG_NAMES = SLIM_DEPLOY_BASE_DOG_NAMES;
