---
layout: transit
title: "U of C Transit"
permalink: /transit/
---

<p class="tr-lede">The fastest way between Hyde Park and downtown right now, across Metra Electric, CTA buses and trains, and UGo shuttles.</p>

<div class="tr-app">
  <section class="tr-panel">
    <form id="tr-form" class="tr-form" autocomplete="off">
      <label>From
        <select id="tr-from"></select>
      </label>
      <button type="button" class="tr-swap" id="tr-swap" title="Swap from and to" aria-label="Swap from and to">&#8645;</button>
      <label>To
        <select id="tr-to"></select>
      </label>
      <label>Leave
        <span class="tr-when">
          <select id="tr-when-mode">
            <option value="now">Now</option>
            <option value="at">At…</option>
          </select>
          <span id="tr-at" class="tr-at" hidden>
            <input type="text" id="tr-time" class="tr-time" inputmode="text" autocomplete="off" spellcheck="false" placeholder="11:30 PM" aria-label="Time (for example 11:30 PM)">
            <input type="text" id="tr-date" class="tr-date" inputmode="numeric" autocomplete="off" spellcheck="false" placeholder="today" aria-label="Date (for example 12/19, or tomorrow; empty for today)">
          </span>
          <input type="hidden" id="tr-when">
        </span>
      </label>
      <p class="tr-hint" id="tr-when-err" role="alert" hidden></p>
      <p class="tr-hint">Tip: click or tap anywhere on the map to start or end a trip there.</p>
    </form>

    <div class="tr-tabs" role="tablist">
      <button role="tab" class="tr-tab is-active" data-tab="trip" aria-selected="true">Best options</button>
      <button role="tab" class="tr-tab" data-tab="near" aria-selected="false">Departures near start</button>
      <button role="tab" class="tr-tab" data-tab="metra" aria-selected="false">Metra Electric</button>
      <button role="tab" class="tr-tab" data-tab="ugo" aria-selected="false">Live vehicles</button>
    </div>
    <div id="tr-out" class="tr-out" aria-live="polite"><p class="tr-muted">Loading schedules…</p></div>
  </section>

  <div class="tr-map-wrap">
    <div id="tr-map" class="tr-map"></div>
    <fieldset id="tr-layers" class="tr-layers"><legend>Show on map</legend></fieldset>
  </div>
</div>

<p class="tr-home"><a href="{{ base_path }}/">&larr; Jason Zhou&rsquo;s homepage</a></p>

<div class="tr-foot">
  <p>
    Trips are planned from the published schedules. Live arrivals are added where they are available, but trains and buses can run late, so check
    <a href="https://www.transitchicago.com/bustracker/">CTA Bus Tracker</a>,
    <a href="https://www.transitchicago.com/traintracker/">CTA Train Tracker</a> or
    <a href="https://metra.com/train-tracker">Metra Train Tracker</a> before you rely on a tight connection.
    Not affiliated with or endorsed by the CTA, Metra or the University of Chicago. <span id="tr-built"></span>
  </p>
  <p class="tr-credits">
    <b>Credits.</b>
    Live bus and train arrivals: data provided by the Chicago Transit Authority, through the
    <a href="https://www.transitchicago.com/developers/bustracker/">CTA Bus Tracker</a> and
    <a href="https://www.transitchicago.com/developers/traintracker/">CTA Train Tracker</a> APIs.
    CTA Bus Tracker is powered by BusTime&reg;, a product of Clever Devices, Inc.
    Live data is provided as is, without any guarantee of availability or accuracy.
    Schedules: CTA, <a href="https://metra.com/developers">Metra</a> and UChicago UGo (published by Passio) GTFS feeds; live UGo shuttle positions from Passio.
    Map: <a href="https://leafletjs.com/">Leaflet</a>; basemap Powered by <a href="https://www.esri.com/">Esri</a> (Esri, HERE, Garmin);
    map data &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors.
  </p>
</div>
