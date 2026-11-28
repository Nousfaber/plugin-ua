(function () {
    'use strict';

    /* =====================================================================
       НАЛАШТУВАННЯ
       ===================================================================== */

    var Defined = {
        api: 'lampac',
        localhost: 'http://batmen.my.to/', // сервер Lampac (необов'язковий, див. fallback нижче)
        apn: 'https://apn.watch/'
    };

    // Сайти, які плагін парсить САМ (без сервера).
    // Якщо домен змінився — просто поправ base.
    // search (необов'язково) — функція, яка будує URL пошуку: search: function (q) { return '...' + q; }
    // item / link / title (необов'язково) — CSS-селектори, якщо стандартні не підійшли.
    var UA_SITES = {
        uakino:     { name: 'UAKino',           base: 'https://uakino.best/' },
        eneyida:    { name: 'Eneyida',          base: 'https://eneyida.tv/' },
        uafix:      { name: 'UAFix',            base: 'https://uafix.net/' },
        uaserial:   { name: 'UASerial',         base: 'https://uaserial.tv/' },
        uaserials:  { name: 'UASerials',        base: 'https://uaserials.my/' },
        kinostrain: { name: 'KinoStrain',       base: 'https://kinostrain.com/' },
        ufdub:      { name: 'UFDub',            base: 'https://ufdub.com/' },
        uani:       { name: 'Uani (аніме)',     base: 'https://uani.fun/' },
        anitube:    { name: 'AniTube (аніме)',  base: 'https://anitube.in.ua/' }
    };

    var SRC_PREFIX = 'ua-'; // префікс ключів власних джерел, щоб не плутати з серверними

    /* =====================================================================
       ДОПОМІЖНІ ФУНКЦІЇ (парсинг сайтів)
       ===================================================================== */

    var uaCache = {};   // плейлисти знайдених відео
    var uaCounter = 0;

    var rchtype = 'web';
    var check = function check(good) {
        rchtype = Lampa.Platform.is('android') ? 'apk' : good ? 'cors' : 'web';
    };

    function absUrl(u, base) {
        u = (u || '').replace(/^\s+|\s+$/g, '');
        if (/^https?:/i.test(u)) return u;
        if (u.indexOf('//') === 0) return 'https:' + u;
        if (u.charAt(0) === '/') return base.replace(/^(https?:\/\/[^\/]+).*$/, '$1') + u;
        return base.replace(/[^\/]*$/, '') + u;
    }

    function normTitle(s) {
        return (s || '').toLowerCase().replace(/[^a-z0-9а-яіїєґё]+/g, '');
    }

    // Безпечний розбір HTML: у "неживому" документі скрипти не виконуються, картинки не вантажаться
    function htmlDoc(html) {
        var d = document.implementation.createHTMLDocument('');
        d.body.innerHTML = html || '';
        return $(d.body);
    }

    function uaSearchUrl(site, q) {
        if (site.search) return site.search(encodeURIComponent(q));
        // Стандартний пошук рушія DLE (на ньому працює більшість українських кіносайтів)
        return site.base + 'index.php?do=search&subaction=search&story=' + encodeURIComponent(q);
    }

    function uaParseSearch(html, site) {
        var $doc = htmlDoc(html);
        var out = [];
        var seen = {};
        var host = site.base.replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0];

        function push(href, title, text) {
            if (!href || href.charAt(0) === '#' || href.indexOf('javascript') === 0) return;
            href = absUrl(href, site.base);
            if (href.indexOf(host) === -1) return;
            title = (title || '').replace(/\s+/g, ' ').replace(/^\s+|\s+$/g, '');
            if (!title || seen[href]) return;
            seen[href] = 1;
            var y = ((text || title).match(/\b(?:19|20)\d{2}\b/) || [])[0] || '';
            out.push({ title: title, url: href, year: y });
        }

        var sel = site.item || '.movie-item, .th-item, .poster-item, .short, .shortstory, .short-item, .movie, article';
        $doc.find(sel).each(function () {
            var $i = $(this);
            var $a = $i.find(site.link || 'a[href$=".html"]').first();
            if (!$a.length) $a = $i.find('a[href]').first();
            var title = $.trim($i.find(site.title || '.movie-title, .th-title, .poster-title, .short-title, .title, h2, h3').first().text()) ||
                $a.attr('title') || $.trim($a.text());
            push($a.attr('href'), title, $i.text());
        });

        // Запасний варіант: усі посилання на сторінки *.html
        if (!out.length) {
            $doc.find('a[href$=".html"]').each(function () {
                var $a = $(this);
                push($a.attr('href'), $a.attr('title') || $a.text(), $a.text());
            });
        }
        return out;
    }

    function uaRank(list, movie) {
        var names = [movie.title, movie.name, movie.original_title, movie.original_name].map(normTitle).filter(function (n) { return n; });
        var year = parseInt(((movie.release_date || movie.first_air_date || '') + '').slice(0, 4)) || 0;

        list.forEach(function (c) {
            var t = normTitle(c.title);
            var s = 0;
            names.forEach(function (n) {
                if (t == n) s = Math.max(s, 3);
                else if (t.length > 2 && (t.indexOf(n) >= 0 || n.indexOf(t) >= 0)) s = Math.max(s, 1);
            });
            c.score = s;
        });

        var good = list.filter(function (c) { return c.score > 0; });
        var matches = good.filter(function (c) {
            var cy = parseInt(c.year) || 0;
            return !year || !cy || Math.abs(cy - year) <= 1;
        });

        var res = { best: null, list: [] };
        if (matches.length == 1) res.best = matches[0];
        var pick = matches.length ? matches : good.length ? good : list;
        pick.sort(function (a, b) { return b.score - a.score; });
        res.list = pick.slice(0, 30);
        return res;
    }

    // Знайти iframe-плеєри та data-file посилання на сторінці
    function uaFrames(html, base) {
        html = (html || '').replace(/\\\//g, '/');
        var out = [];
        var regs = [
            /<iframe[^>]+?(?:data-src|src)\s*=\s*["']([^"']+)["']/gi,
            /data-file\s*=\s*["']([^"']+)["']/gi
        ];
        regs.forEach(function (re) {
            var m;
            while ((m = re.exec(html))) {
                var u = absUrl(m[1], base);
                if (/youtube|youtu\.be|facebook|vk\.com\/share|about:blank/i.test(u)) continue;
                if (/^https?:/i.test(u) && out.indexOf(u) == -1) out.push(u);
            }
        });
        return out;
    }

    // Розгорнути вкладений плейлист (folder -> folder -> file) у плаский список
    function uaFlatten(list, path, out) {
        list.forEach(function (e) {
            var p = path.concat([e.title || '']);
            if (e.folder) uaFlatten(e.folder, p, out);
            else if (e.file) out.push({ path: p, file: e.file });
        });
    }

    // Дістати відео з HTML плеєра. Повертає масив "листків" або null
    function uaExtract(html) {
        html = (html || '').replace(/\\\//g, '/');

        // 1) плейлист JSON: file:'[{"title":...,"folder":[...]}]'
        var m = html.match(/file\s*:\s*(['"])(\[\{[\s\S]*?\}\])\1/);
        if (m) {
            var arr = null;
            try { arr = JSON.parse(m[2]); } catch (e) {
                try { arr = JSON.parse(m[2].replace(/\\"/g, '"')); } catch (e2) { arr = null; }
            }
            if (arr) {
                var leaves = [];
                uaFlatten(arr, [], leaves);
                if (leaves.length) return leaves;
            }
        }

        // 2) одне посилання: file:"https://...m3u8" (можливо зі списком якостей)
        m = html.match(/file\s*:\s*(['"])((?:\[[^\]'"]+\]\s*)?(?:https?:)?\/\/[^'"]+)\1/);
        if (m) return [{ path: [], file: m[2].indexOf('//') === 0 ? 'https:' + m[2] : m[2] }];

        // 3) будь-який m3u8/mp4 у коді
        m = html.match(/(https?:\/\/[^"'\s\\<>]+\.(?:m3u8|mp4)[^"'\s\\<>]*)/i);
        if (m) return [{ path: [], file: m[1] }];

        return null;
    }

    // "[360p]url,[720p]url" -> { url, quality }
    function uaQuality(f) {
        f = (f + '').replace(/^\s+|\s+$/g, '');
        var re = /\[([^\]]+)\]\s*(https?:\/\/[^\s,;\[]+)/g;
        var m, q = {}, last = '', cnt = 0;
        while ((m = re.exec(f))) {
            q[m[1]] = m[2];
            last = m[2];
            cnt++;
        }
        if (cnt) return { url: last, quality: q };
        return { url: f.split(/[\s,]/)[0], quality: null };
    }

    // Перетворити "листки" на структуру: фільм або сезони -> озвучки -> серії
    function uaBuild(leaves) {
        var movie = [];
        var seasons = {};

        leaves.forEach(function (l) {
            var season = null, ep = null, voice = [];
            l.path.forEach(function (t) {
                var tt = (t || '').replace(/^\s+|\s+$/g, '');
                var num = parseInt((tt.match(/\d+/) || [])[0]);
                if (/сезон|season/i.test(tt)) season = num || 1;
                else if (/сері|сери|епізод|episode|^ep\b/i.test(tt) || /^\d+$/.test(tt)) ep = { n: num, title: tt };
                else if (tt) voice.push(tt);
            });
            var q = uaQuality(l.file);
            var vn = voice.join(' / ') || 'Основне';

            if (season === null && ep === null) {
                movie.push({ voice: vn, url: q.url, quality: q.quality });
            } else {
                if (season === null) season = 1;
                var s = seasons[season] || (seasons[season] = { n: season, voices: [], map: {} });
                if (!s.map[vn]) {
                    s.map[vn] = { name: vn, eps: [] };
                    s.voices.push(s.map[vn]);
                }
                var v = s.map[vn];
                v.eps.push({
                    n: ep && ep.n ? ep.n : v.eps.length + 1,
                    title: ep ? ep.title : '',
                    url: q.url,
                    quality: q.quality
                });
            }
        });

        var list = Object.keys(seasons).map(Number).sort(function (a, b) { return a - b; }).map(function (k) { return seasons[k]; });
        return { movie: movie, seasons: list };
    }

    /* =====================================================================
       ЗАВАНТАЖЕННЯ ПЛАГІНА
       ===================================================================== */

    var unic_id = Lampa.Storage.get('lampac_unic_id', '');
    if (!unic_id) {
        unic_id = Lampa.Utils.uid(8).toLowerCase();
        Lampa.Storage.set('lampac_unic_id', unic_id);
    }

    if (Lampa.Platform.is('android') || Lampa.Platform.is('tizen')) check(true);
    else {
        var net = new Lampa.Reguest();
        net.silent('https://github.com/', function () {
            check(true);
        }, function () {
            check(false);
        }, false, { dataType: 'text' });
    }

    var Network = Lampa.Reguest;

    function component(object) {
        var network = new Network();
        var scroll = new Lampa.Scroll({ mask: true, over: true });
        var files = new Lampa.Explorer(object);
        var filter = new Lampa.Filter(object);
        var sources = {};
        var last;
        var source;
        var balanser;
        var initialized;
        var destroyed = false;
        var balanser_timer;
        var images = [];
        var number_of_requests = 0;
        var number_of_requests_timer;
        var life_wait_times = 0;
        var life_wait_timer;
        var hubConnection;
        var hub_timer;
        var filter_sources = {};
        var filter_translate = {
            season: Lampa.Lang.translate('torrent_serial_season'),
            voice: Lampa.Lang.translate('torrent_parser_voice'),
            source: Lampa.Lang.translate('settings_rest_source')
        };
        var filter_find = { season: [], voice: [] };

        // Балансери сервера, для яких показується кнопка пошуку
        var balansers_with_search = [
            'eneyida', 'kinoukr', 'uakino', 'uafix', 'uaserial', 'uaserials', 'kinoteatr', 'jarvis',
            'seasonvar', 'lostfilmhd', 'kinotochka', 'kinopub', 'kinoprofi', 'kinokrad', 'kinobase',
            'filmix', 'filmixtv', 'redheadsound', 'animevost', 'animego', 'animedia', 'animebesst',
            'anilibria', 'rezka', 'rhsprem', 'kodik', 'remux', 'animelib'
        ];

        function account(url) {
            url = url + '';
            if (url.indexOf('account_email=') == -1) {
                var email = Lampa.Storage.get('account_email');
                if (email) url = Lampa.Utils.addUrlComponent(url, 'account_email=' + encodeURIComponent(email));
            }
            if (url.indexOf('uid=') == -1) {
                var uid = Lampa.Storage.get('lampac_unic_id', '');
                if (uid) url = Lampa.Utils.addUrlComponent(url, 'uid=' + encodeURIComponent(uid));
            }
            return url;
        }

        function balanserName(j) {
            var bals = j.balanser;
            var name = j.name.split(' ')[0];
            return (bals || name).toLowerCase();
        }

        // Додає наші сайти до списку джерел (поруч із серверними)
        function addCustomSources() {
            Object.keys(UA_SITES).forEach(function (k) {
                var key = SRC_PREFIX + k;
                if (!sources[key]) {
                    sources[key] = {
                        url: 'ua:search:' + k,
                        name: UA_SITES[k].name + ' ●',
                        show: true
                    };
                }
            });
            filter_sources = Lampa.Arrays.getKeys(sources);
        }

        function clarificationSearchAdd(value) {
            var id = Lampa.Utils.hash(object.movie.number_of_seasons ? object.movie.original_name : object.movie.original_title);
            var all = Lampa.Storage.get('clarification_search', '{}');
            all[id] = value;
            Lampa.Storage.set('clarification_search', all);
        }

        function clarificationSearchDelete() {
            var id = Lampa.Utils.hash(object.movie.number_of_seasons ? object.movie.original_name : object.movie.original_title);
            var all = Lampa.Storage.get('clarification_search', '{}');
            delete all[id];
            Lampa.Storage.set('clarification_search', all);
        }

        this.initialize = function () {
            var _this = this;
            this.loading(true);
            filter.onSearch = function (value) {
                clarificationSearchAdd(value);
                Lampa.Activity.replace({
                    search: value,
                    clarification: true
                });
            };
            filter.onBack = function () {
                _this.start();
            };
            filter.render().find('.selector').on('hover:enter', function () {
                clearInterval(balanser_timer);
            });
            filter.render().find('.filter--search').appendTo(filter.render().find('.torrent-filter'));
            filter.onSelect = function (type, a, b) {
                if (type == 'filter') {
                    if (a.reset) {
                        clarificationSearchDelete();
                        _this.replaceChoice({
                            season: 0,
                            voice: 0,
                            voice_url: '',
                            voice_name: ''
                        });
                        setTimeout(function () {
                            Lampa.Select.close();
                            Lampa.Activity.replace({ clarification: 0 });
                        }, 10);
                    } else {
                        var url = filter_find[a.stype][b.index].url;
                        var choice = _this.getChoice();
                        if (a.stype == 'voice') {
                            choice.voice_name = filter_find.voice[b.index].title;
                            choice.voice_url = url;
                        }
                        choice[a.stype] = b.index;
                        _this.saveChoice(choice);
                        _this.reset();
                        _this.request(url);
                        setTimeout(Lampa.Select.close, 10);
                    }
                } else if (type == 'sort') {
                    Lampa.Select.close();
                    object.lampac_custom_select = a.source;
                    _this.changeBalanser(a.source);
                }
            };
            if (filter.addButtonBack) filter.addButtonBack();
            filter.render().find('.filter--sort span').text(Lampa.Lang.translate('lampac_balanser'));
            scroll.body().addClass('torrent-list');
            files.appendFiles(scroll.render());
            files.appendHead(filter.render());
            scroll.minus(files.render().find('.explorer__files-head'));
            scroll.body().append(Lampa.Template.get('lampac_content_loading'));
            Lampa.Controller.enable('content');
            this.loading(false);
            this.externalids().then(function () {
                return _this.createSource();
            }).then(function (json) {
                var own = balanser.indexOf(SRC_PREFIX) === 0;
                if (!own && !balansers_with_search.find(function (b) {
                    return balanser.slice(0, b.length) == b;
                })) {
                    filter.render().find('.filter--search').addClass('hide');
                }
                _this.search();
            }).catch(function (e) {
                _this.noConnectToServer(e);
            });
        };

        this.rch = function (json, noreset) {
            var _this2 = this;
            var load = function load() {
                if (hubConnection) {
                    hubConnection.stop();
                    hubConnection = null;
                }
                hubConnection = new signalR.HubConnectionBuilder().withUrl(json.ws).build();
                hubConnection.on("RchClient", function (rchId, url, data, headers) {
                    var reff = $('head meta[name="referrer"]').attr('content');
                    function result(html) {
                        $('head meta[name="referrer"]').attr('content', reff);
                        if (Lampa.Arrays.isObject(html) || Lampa.Arrays.isArray(html)) html = JSON.stringify(html);
                        network.silent(json.result, false, false, {
                            id: rchId,
                            value: html
                        }, { dataType: 'text', timeout: 1000 * 5 });
                    }
                    $('head meta[name="referrer"]').attr('content', 'origin');
                    network["native"](url, result, function () {
                        result('');
                    }, data, { dataType: 'text', timeout: 1000 * json.timeout, headers: headers });
                });
                hubConnection.start().then(function () {
                    hubConnection.invoke("Registry", "rch").then(function () {
                        if (!noreset) _this2.find();
                        else noreset();
                    });
                }).catch(function (err) {
                    console.error(err.toString());
                });
                hub_timer = setTimeout(function () {
                    hubConnection.stop();
                }, 1000 * json.keepalive);
            };
            if (typeof signalR == 'undefined') {
                Lampa.Utils.putScript([Defined.localhost + "signalr-6.0.25_es5.js"], function () {}, false, function () {
                    load();
                }, true);
            } else load();
        };

        this.externalids = function () {
            return new Promise(function (resolve, reject) {
                if (!object.movie.imdb_id || !object.movie.kinopoisk_id) {
                    var query = [];
                    query.push('id=' + object.movie.id);
                    query.push('serial=' + (object.movie.name ? 1 : 0));
                    if (object.movie.imdb_id) query.push('imdb_id=' + (object.movie.imdb_id || ''));
                    if (object.movie.kinopoisk_id) query.push('kinopoisk_id=' + (object.movie.kinopoisk_id || ''));
                    var url = Defined.localhost + 'externalids?' + query.join('&');
                    network.timeout(10000);
                    network.silent(account(url), function (json) {
                        for (var name in json) {
                            object.movie[name] = json[name];
                        }
                        resolve();
                    }, function () {
                        resolve();
                    });
                } else resolve();
            });
        };

        this.updateBalanser = function (balanser_name) {
            var last_select_balanser = Lampa.Storage.cache('online_last_balanser', 3000, {});
            last_select_balanser[object.movie.id] = balanser_name;
            Lampa.Storage.set('online_last_balanser', last_select_balanser);
        };

        this.changeBalanser = function (balanser_name) {
            this.updateBalanser(balanser_name);
            Lampa.Storage.set('online_balanser', balanser_name);
            var to = this.getChoice(balanser_name);
            var from = this.getChoice();
            if (from.voice_name) to.voice_name = from.voice_name;
            this.saveChoice(to, balanser_name);
            Lampa.Activity.replace();
        };

        this.requestParams = function (url) {
            var query = [];
            var card_source = object.movie.source || 'tmdb';
            query.push('id=' + object.movie.id);
            if (object.movie.imdb_id) query.push('imdb_id=' + (object.movie.imdb_id || ''));
            if (object.movie.kinopoisk_id) query.push('kinopoisk_id=' + (object.movie.kinopoisk_id || ''));
            query.push('title=' + encodeURIComponent(object.clarification ? object.search : object.movie.title || object.movie.name));
            query.push('original_title=' + encodeURIComponent(object.movie.original_title || object.movie.original_name));
            query.push('serial=' + (object.movie.name ? 1 : 0));
            query.push('original_language=' + (object.movie.original_language || ''));
            query.push('year=' + ((object.movie.release_date || object.movie.first_air_date || '0000') + '').slice(0, 4));
            query.push('source=' + card_source);
            query.push('rchtype=' + rchtype);
            query.push('clarification=' + (object.clarification ? 1 : 0));
            if (Lampa.Storage.get('account_email', '')) query.push('cub_id=' + Lampa.Utils.hash(Lampa.Storage.get('account_email', '')));
            return url + (url.indexOf('?') >= 0 ? '&' : '?') + query.join('&');
        };

        this.getLastChoiceBalanser = function () {
            var last_select_balanser = Lampa.Storage.cache('online_last_balanser', 3000, {});
            if (last_select_balanser[object.movie.id]) {
                return last_select_balanser[object.movie.id];
            } else {
                return Lampa.Storage.get('online_balanser', filter_sources[0] || '');
            }
        };

        this.startSource = function (json) {
            return new Promise(function (resolve, reject) {
                (json || []).forEach(function (j) {
                    var name = balanserName(j);
                    sources[name] = {
                        url: j.url,
                        name: j.name,
                        show: typeof j.show == 'undefined' ? true : j.show
                    };
                });
                addCustomSources();
                if (filter_sources.length) {
                    var last_select_balanser = Lampa.Storage.cache('online_last_balanser', 3000, {});
                    if (last_select_balanser[object.movie.id]) {
                        balanser = last_select_balanser[object.movie.id];
                    } else {
                        balanser = Lampa.Storage.get('online_balanser', filter_sources[0]);
                    }
                    if (!sources[balanser]) balanser = filter_sources[0];
                    if (!sources[balanser].show && !object.lampac_custom_select) balanser = filter_sources[0];
                    source = sources[balanser].url;
                    resolve(json);
                } else {
                    reject();
                }
            });
        };

        this.lifeSource = function () {
            var _this3 = this;
            return new Promise(function (resolve, reject) {
                var url = _this3.requestParams(Defined.localhost + 'lifeevents?memkey=' + (_this3.memkey || ''));
                var red = false;
                var gou = function gou(json, any) {
                    if (json.accsdb) return reject(json);
                    var last_balanser = _this3.getLastChoiceBalanser();
                    if (!red) {
                        var _filter = json.online.filter(function (c) {
                            return any ? c.show : c.show && c.name.toLowerCase() == last_balanser;
                        });
                        // Якщо останнім був наш власний сайт — не чекаємо серверні балансери
                        if (_filter.length || (!any && last_balanser.indexOf(SRC_PREFIX) === 0)) {
                            red = true;
                            resolve(json.online.filter(function (c) {
                                return c.show;
                            }));
                        } else if (any) {
                            reject();
                        }
                    }
                };
                var fin = function fin(call) {
                    if (destroyed) return;
                    network.timeout(3000);
                    network.silent(account(url), function (json) {
                        life_wait_times++;
                        filter_sources = [];
                        sources = {};
                        json.online.forEach(function (j) {
                            var name = balanserName(j);
                            sources[name] = {
                                url: j.url,
                                name: j.name,
                                show: typeof j.show == 'undefined' ? true : j.show
                            };
                        });
                        addCustomSources();
                        filter.set('sort', filter_sources.map(function (e) {
                            return {
                                title: sources[e].name,
                                source: e,
                                selected: e == balanser,
                                ghost: !sources[e].show
                            };
                        }));
                        filter.chosen('sort', [sources[balanser] ? sources[balanser].name : balanser]);
                        gou(json);
                        var lastb = _this3.getLastChoiceBalanser();
                        if (life_wait_times > 15 || json.ready) {
                            filter.render().find('.lampac-balanser-loader').remove();
                            gou(json, true);
                        } else if (!red && sources[lastb] && sources[lastb].show) {
                            gou(json, true);
                            life_wait_timer = setTimeout(fin, 1000);
                        } else {
                            life_wait_timer = setTimeout(fin, 1000);
                        }
                    }, function () {
                        life_wait_times++;
                        if (life_wait_times > 15) {
                            reject();
                        } else {
                            life_wait_timer = setTimeout(fin, 1000);
                        }
                    });
                };
                fin();
            });
        };

        this.createSource = function () {
            var _this4 = this;
            return new Promise(function (resolve, reject) {
                // Якщо сервер недоступний — працюємо лише з власними сайтами
                var fallback = function (e) {
                    if (e && e.accsdb) return reject(e);
                    _this4.startSource([]).then(resolve).catch(reject);
                };
                var url = _this4.requestParams(Defined.localhost + 'lite/events?life=true');
                network.timeout(15000);
                network.silent(account(url), function (json) {
                    if (json.accsdb) return reject(json);
                    if (json.life) {
                        _this4.memkey = json.memkey;
                        filter.render().find('.filter--sort').append('<span class="lampac-balanser-loader" style="width: 1.2em; height: 1.2em; margin-top: 0; background: url(./img/loader.svg) no-repeat 50% 50%; background-size: contain; margin-left: 0.5em"></span>');
                        _this4.lifeSource().then(_this4.startSource).then(resolve).catch(fallback);
                    } else {
                        _this4.startSource(json).then(resolve).catch(fallback);
                    }
                }, fallback);
            });
        };

        this.create = function () {
            return this.render();
        };

        this.search = function () {
            this.filter({ source: filter_sources }, this.getChoice());
            this.find();
        };

        this.find = function () {
            if (source.indexOf('ua:') === 0) this.request(source);
            else this.request(this.requestParams(source));
        };

        this.request = function (url) {
            var _this = this;
            number_of_requests++;
            if (number_of_requests < 10) {
                if (url.indexOf('ua:') === 0) this.uaRequest(url);
                else network["native"](account(url), this.parse.bind(this), this.doesNotAnswer.bind(this), false, { dataType: 'text' });
                clearTimeout(number_of_requests_timer);
                number_of_requests_timer = setTimeout(function () {
                    number_of_requests = 0;
                }, 4000);
            } else this.empty();
        };

        /* ---------------- власні сайти ---------------- */

        this.uaGet = function (url, ok, fail, referer) {
            var params = { dataType: 'text' };
            if (referer) params.headers = { Referer: referer };
            network.timeout(15000);
            network["native"](url, function (r) {
                if (!destroyed) ok(r);
            }, function (e) {
                if (!destroyed) fail(e);
            }, false, params);
        };

        // ua:search:<site> | ua:page:<site>:<url> | ua:season:<token>:<i> | ua:voice:<token>:<i>:<j>
        this.uaRequest = function (url) {
            var p = url.split(':');
            if (p[1] == 'search') return this.uaSearch(p[2]);
            if (p[1] == 'page') return this.uaOpenPage(p[2], decodeURIComponent(p[3]));
            if (p[1] == 'season') return this.uaEpisodes(p[2], parseInt(p[3]), 0);
            if (p[1] == 'voice') return this.uaEpisodes(p[2], parseInt(p[3]), parseInt(p[4]));
            this.empty();
        };

        this.uaSearch = function (key) {
            var _this = this;
            var site = UA_SITES[key];
            if (!site) return this.empty();

            var queries = [];
            var t1 = object.clarification ? object.search : (object.movie.title || object.movie.name);
            var t2 = object.movie.original_title || object.movie.original_name;
            if (t1) queries.push(t1);
            if (t2 && t2 != t1 && !object.clarification) queries.push(t2);

            var all = [];
            var failed = false;
            var i = 0;

            function done() {
                if (!all.length) return failed ? _this.doesNotAnswer() : _this.empty();
                var ranked = uaRank(all, object.movie);
                if (ranked.best) {
                    _this.request('ua:page:' + key + ':' + encodeURIComponent(ranked.best.url));
                } else {
                    _this.parse(JSON.stringify({
                        items: ranked.list.map(function (c) {
                            return {
                                similar: true,
                                method: 'link',
                                text: c.title,
                                year: c.year,
                                url: 'ua:page:' + key + ':' + encodeURIComponent(c.url)
                            };
                        })
                    }));
                }
            }

            (function next() {
                if (i >= queries.length) return done();
                var q = queries[i++];
                _this.uaGet(uaSearchUrl(site, q), function (html) {
                    all = all.concat(uaParseSearch(html, site));
                    if (all.length) done();
                    else next();
                }, function () {
                    failed = true;
                    next();
                }, site.base);
            })();
        };

        this.uaOpenPage = function (key, href) {
            var _this = this;
            var site = UA_SITES[key];
            if (!site) return this.empty();

            function tryFrames(list, i) {
                if (i >= list.length) return _this.empty();
                _this.uaGet(list[i], function (h) {
                    var r = uaExtract(h);
                    if (r) _this.uaShow(r);
                    else tryFrames(list, i + 1);
                }, function () {
                    tryFrames(list, i + 1);
                }, href);
            }

            this.uaGet(href, function (html) {
                var direct = uaExtract(html);
                if (direct) return _this.uaShow(direct);

                var frames = uaFrames(html, href);
                if (frames.length) return tryFrames(frames, 0);

                // Експериментально: на DLE-сайтах плеєр часто підвантажується окремим запитом
                var id = (href.match(/\/(\d+)-[^\/]*$/) || [])[1];
                if (!id) return _this.empty();
                _this.uaGet(site.base + 'engine/ajax/playlists.php?news_id=' + id + '&xfield=playlist&time=' + Date.now(), function (txt) {
                    var j = Lampa.Arrays.decodeJson(txt, {});
                    var f2 = uaFrames((j && j.response) || txt, href);
                    if (f2.length) tryFrames(f2, 0);
                    else _this.empty();
                }, function () {
                    _this.empty();
                }, href);
            }, function () {
                _this.doesNotAnswer();
            }, site.base);
        };

        this.uaShow = function (leaves) {
            var pl = uaBuild(leaves);
            var token = (++uaCounter).toString(36) + Date.now().toString(36);
            uaCache[token] = pl;

            if (pl.movie.length) {
                return this.parse(JSON.stringify({
                    items: pl.movie.map(function (m) {
                        var it = { method: 'play', url: m.url, text: m.voice, voice_name: m.voice };
                        if (m.quality) it.quality = m.quality;
                        return it;
                    })
                }));
            }
            if (!pl.seasons.length) return this.empty();
            if (pl.seasons.length == 1) return this.uaEpisodes(token, 0, 0);

            this.parse(JSON.stringify({
                items: pl.seasons.map(function (s, i) {
                    return { method: 'link', text: 'Сезон ' + s.n, url: 'ua:season:' + token + ':' + i, season: s.n };
                })
            }));
        };

        this.uaEpisodes = function (token, si, vi) {
            var pl = uaCache[token];
            var s = pl && pl.seasons[si];
            if (!s) return this.empty();
            var v = s.voices[vi] || s.voices[0];

            var items = v.eps.map(function (ep) {
                var it = {
                    method: 'play',
                    url: ep.url,
                    season: s.n,
                    episode: ep.n,
                    text: ep.title || ('Серія ' + ep.n),
                    voice_name: v.name
                };
                if (ep.quality) it.quality = ep.quality;
                return it;
            });
            var buttons = s.voices.length > 1 ? s.voices.map(function (x, i) {
                return { text: x.name, url: 'ua:voice:' + token + ':' + si + ':' + i, active: x === v };
            }) : [];

            this.parse(JSON.stringify({ items: items, buttons: buttons }));
        };

        /* ---------------- решта (оригінальна логіка Lampac) ---------------- */

        this.parseJsonDate = function (str, name) {
            try {
                var html = $('<div>' + str + '</div>');
                var elems = [];
                html.find(name).each(function () {
                    var item = $(this);
                    var data = JSON.parse(item.attr('data-json'));
                    var season = item.attr('s');
                    var episode = item.attr('e');
                    var text = item.text();
                    if (!object.movie.name) {
                        if (text.match(/\d+p/i)) {
                            if (!data.quality) {
                                data.quality = {};
                                data.quality[text] = data.url;
                            }
                            text = object.movie.title;
                        }
                        if (text == 'По умолчанию') {
                            text = object.movie.title;
                        }
                    }
                    if (episode) data.episode = parseInt(episode);
                    if (season) data.season = parseInt(season);
                    if (text) data.text = text;
                    data.active = item.hasClass('active');
                    elems.push(data);
                });
                return elems;
            } catch (e) {
                return [];
            }
        };

        this.getFileUrl = function (file, call) {
            var _this = this;
            if (Lampa.Storage.field('player') !== 'inner' && file.stream && Lampa.Platform.is('apple')) {
                var newfile = Lampa.Arrays.clone(file);
                newfile.method = 'play';
                newfile.url = file.stream;
                call(newfile, {});
            } else if (file.method == 'play') {
                call(file, {});
            } else {
                Lampa.Loading.start(function () {
                    Lampa.Loading.stop();
                    Lampa.Controller.toggle('content');
                    network.clear();
                });
                network["native"](account(file.url), function (json) {
                    if (json.rch) {
                        _this.rch(json, function () {
                            Lampa.Loading.stop();
                            _this.getFileUrl(file, call);
                        });
                    } else {
                        Lampa.Loading.stop();
                        call(json, json);
                    }
                }, function () {
                    Lampa.Loading.stop();
                    call(false, {});
                });
            }
        };

        this.toPlayElement = function (file) {
            var play = {
                title: file.title,
                url: file.url,
                quality: file.qualitys,
                timeline: file.timeline,
                subtitles: file.subtitles,
                callback: file.mark
            };
            return play;
        };

        this.appendAPN = function (data) {
            if (Defined.api.indexOf('pwa') == 0 && Defined.apn.length && data.url && typeof data.url == 'string' && data.url.indexOf(Defined.apn) == -1) {
                data.url_reserve = Defined.apn + data.url;
            }
        };

        this.setDefaultQuality = function (data) {
            if (data.quality && Lampa.Arrays.getKeys(data.quality).length) {
                for (var q in data.quality) {
                    if (parseInt(q) == Lampa.Storage.field('video_quality_default')) {
                        data.url = data.quality[q];
                        this.appendAPN(data);
                        break;
                    }
                }
            }
        };

        this.display = function (videos) {
            var _this5 = this;
            this.draw(videos, {
                onEnter: function onEnter(item, html) {
                    _this5.getFileUrl(item, function (json, json_call) {
                        if (json && json.url) {
                            var playlist = [];
                            var first = _this5.toPlayElement(item);
                            first.url = json.url;
                            first.quality = json_call.quality || item.qualitys;
                            first.subtitles = json.subtitles;
                            _this5.appendAPN(first);
                            _this5.setDefaultQuality(first);
                            if (item.season) {
                                videos.forEach(function (elem) {
                                    var cell = _this5.toPlayElement(elem);
                                    if (elem == item) cell.url = json.url;
                                    else {
                                        if (elem.method == 'call') {
                                            if (Lampa.Storage.field('player') !== 'inner') {
                                                cell.url = elem.stream;
                                                delete cell.quality;
                                            } else {
                                                cell.url = function (call) {
                                                    _this5.getFileUrl(elem, function (stream, stream_json) {
                                                        if (stream.url) {
                                                            cell.url = stream.url;
                                                            cell.quality = stream_json.quality || elem.qualitys;
                                                            cell.subtitles = stream.subtitles;
                                                            _this5.appendAPN(cell);
                                                            _this5.setDefaultQuality(cell);
                                                            elem.mark();
                                                        } else {
                                                            cell.url = '';
                                                            Lampa.Noty.show(Lampa.Lang.translate('lampac_nolink'));
                                                        }
                                                        call();
                                                    }, function () {
                                                        cell.url = '';
                                                        call();
                                                    });
                                                };
                                            }
                                        } else {
                                            cell.url = elem.url;
                                        }
                                    }
                                    _this5.appendAPN(cell);
                                    _this5.setDefaultQuality(cell);
                                    playlist.push(cell);
                                });
                            } else {
                                playlist.push(first);
                            }
                            if (playlist.length > 1) first.playlist = playlist;
                            if (first.url) {
                                Lampa.Player.play(first);
                                Lampa.Player.playlist(playlist);
                                item.mark();
                                _this5.updateBalanser(balanser);
                            } else {
                                Lampa.Noty.show(Lampa.Lang.translate('lampac_nolink'));
                            }
                        } else {
                            Lampa.Noty.show(Lampa.Lang.translate('lampac_nolink'));
                        }
                    }, true);
                },
                onContextMenu: function onContextMenu(item, html, data, call) {
                    _this5.getFileUrl(item, function (stream) {
                        call({
                            file: stream.url,
                            quality: item.qualitys
                        });
                    }, true);
                }
            });
            this.filter({
                season: filter_find.season.map(function (s) {
                    return s.title;
                }),
                voice: filter_find.voice.map(function (b) {
                    return b.title;
                })
            }, this.getChoice());
        };

        this.parse = function (str) {
            var json = Lampa.Arrays.decodeJson(str, {});
            if (Lampa.Arrays.isObject(str) && str.rch) json = str;
            if (json.rch) return this.rch(json);
            try {
                var items = json.items || this.parseJsonDate(str, '.videos__item');
                var buttons = json.buttons || this.parseJsonDate(str, '.videos__button');
                if (items.length == 1 && items[0].method == 'link' && !items[0].similar) {
                    filter_find.season = items.map(function (s) {
                        return { title: s.text, url: s.url };
                    });
                    this.replaceChoice({ season: 0 });
                    this.request(items[0].url);
                } else {
                    this.activity.loader(false);
                    var videos = items.filter(function (v) {
                        return v.method == 'play' || v.method == 'call';
                    });
                    var similar = items.filter(function (v) {
                        return v.similar;
                    });
                    if (videos.length) {
                        if (buttons.length) {
                            filter_find.voice = buttons.map(function (b) {
                                return { title: b.text, url: b.url };
                            });
                            var select_voice_url = this.getChoice(balanser).voice_url;
                            var select_voice_name = this.getChoice(balanser).voice_name;
                            var find_voice_url = buttons.find(function (v) {
                                return v.url == select_voice_url;
                            });
                            var find_voice_name = buttons.find(function (v) {
                                return v.text == select_voice_name;
                            });
                            var find_voice_active = buttons.find(function (v) {
                                return v.active;
                            });
                            if (find_voice_url && !find_voice_url.active) {
                                this.replaceChoice({
                                    voice: buttons.indexOf(find_voice_url),
                                    voice_name: find_voice_url.text
                                });
                                this.request(find_voice_url.url);
                            } else if (find_voice_name && !find_voice_name.active) {
                                this.replaceChoice({
                                    voice: buttons.indexOf(find_voice_name),
                                    voice_name: find_voice_name.text
                                });
                                this.request(find_voice_name.url);
                            } else {
                                if (find_voice_active) {
                                    this.replaceChoice({
                                        voice: buttons.indexOf(find_voice_active),
                                        voice_name: find_voice_active.text
                                    });
                                }
                                this.display(videos);
                            }
                        } else {
                            this.replaceChoice({
                                voice: 0,
                                voice_url: '',
                                voice_name: ''
                            });
                            this.display(videos);
                        }
                    } else if (items.length) {
                        if (similar.length) {
                            this.similars(similar);
                            this.activity.loader(false);
                        } else {
                            filter_find.season = items.map(function (s) {
                                return { title: s.text, url: s.url };
                            });
                            var select_season = this.getChoice(balanser).season;
                            var season = filter_find.season[select_season];
                            if (!season) season = filter_find.season[0];
                            this.request(season.url);
                        }
                    } else {
                        this.doesNotAnswer(json);
                    }
                }
            } catch (e) {
                console.log('Lampac', 'error', e.stack);
                this.doesNotAnswer(e);
            }
        };

        this.similars = function (json) {
            var _this6 = this;
            scroll.clear();
            json.forEach(function (elem) {
                elem.title = elem.text;
                elem.info = '';
                var info = [];
                var year = ((elem.start_date || elem.year || object.movie.release_date || object.movie.first_air_date || '') + '').slice(0, 4);
                if (year) info.push(year);
                if (elem.details) info.push(elem.details);
                var name = elem.title || elem.text;
                elem.title = name;
                elem.time = elem.time || '';
                elem.info = info.join('<span class="online-prestige-split">●</span>');
                var item = Lampa.Template.get('lampac_prestige_folder', elem);
                item.on('hover:enter', function () {
                    _this6.reset();
                    _this6.request(elem.url);
                }).on('hover:focus', function (e) {
                    last = e.target;
                    scroll.update($(e.target), true);
                });
                scroll.append(item);
            });
            this.filter({
                season: filter_find.season.map(function (s) {
                    return s.title;
                }),
                voice: filter_find.voice.map(function (b) {
                    return b.title;
                })
            }, this.getChoice());
            Lampa.Controller.enable('content');
        };

        this.getChoice = function (for_balanser) {
            var data = Lampa.Storage.cache('online_choice_' + (for_balanser || balanser), 3000, {});
            var save = data[object.movie.id] || {};
            Lampa.Arrays.extend(save, {
                season: 0,
                voice: 0,
                voice_name: '',
                voice_id: 0,
                episodes_view: {},
                movie_view: ''
            });
            return save;
        };

        this.saveChoice = function (choice, for_balanser) {
            var data = Lampa.Storage.cache('online_choice_' + (for_balanser || balanser), 3000, {});
            data[object.movie.id] = choice;
            Lampa.Storage.set('online_choice_' + (for_balanser || balanser), data);
            this.updateBalanser(for_balanser || balanser);
        };

        this.replaceChoice = function (choice, for_balanser) {
            var to = this.getChoice(for_balanser);
            Lampa.Arrays.extend(to, choice, true);
            this.saveChoice(to, for_balanser);
        };

        this.clearImages = function () {
            images.forEach(function (img) {
                img.onerror = function () {};
                img.onload = function () {};
                img.src = '';
            });
            images = [];
        };

        this.reset = function () {
            last = false;
            clearInterval(balanser_timer);
            network.clear();
            this.clearImages();
            scroll.render().find('.empty').remove();
            scroll.clear();
            scroll.reset();
            scroll.body().append(Lampa.Template.get('lampac_content_loading'));
        };

        this.loading = function (status) {
            if (status) this.activity.loader(true);
            else {
                this.activity.loader(false);
                this.activity.toggle();
            }
        };

        this.filter = function (filter_items, choice) {
            var _this7 = this;
            var select = [];
            var add = function add(type, title) {
                var need = _this7.getChoice();
                var items = filter_items[type];
                var subitems = [];
                var value = need[type];
                items.forEach(function (name, i) {
                    subitems.push({
                        title: name,
                        selected: value == i,
                        index: i
                    });
                });
                select.push({
                    title: title,
                    subtitle: items[value],
                    items: subitems,
                    stype: type
                });
            };
            filter_items.source = filter_sources;
            select.push({
                title: Lampa.Lang.translate('torrent_parser_reset'),
                reset: true
            });
            this.saveChoice(choice);
            if (filter_items.voice && filter_items.voice.length) add('voice', Lampa.Lang.translate('torrent_parser_voice'));
            if (filter_items.season && filter_items.season.length) add('season', Lampa.Lang.translate('torrent_serial_season'));
            filter.set('filter', select);
            filter.set('sort', filter_sources.map(function (e) {
                return {
                    title: sources[e].name,
                    source: e,
                    selected: e == balanser,
                    ghost: !sources[e].show
                };
            }));
            this.selected(filter_items);
        };

        this.selected = function (filter_items) {
            var need = this.getChoice(),
                select = [];
            for (var i in need) {
                if (filter_items[i] && filter_items[i].length) {
                    if (i == 'voice') {
                        select.push(filter_translate[i] + ': ' + filter_items[i][need[i]]);
                    } else if (i !== 'source') {
                        if (filter_items.season.length >= 1) {
                            select.push(filter_translate.season + ': ' + filter_items[i][need[i]]);
                        }
                    }
                }
            }
            filter.chosen('filter', select);
            filter.chosen('sort', [sources[balanser] ? sources[balanser].name : balanser]);
        };

        this.getEpisodes = function (season, call) {
            var episodes = [];
            if (['cub', 'tmdb'].indexOf(object.movie.source || 'tmdb') == -1) return call(episodes);
            if (typeof object.movie.id == 'number' && object.movie.name) {
                var tmdburl = 'tv/' + object.movie.id + '/season/' + season + '?api_key=' + Lampa.TMDB.key() + '&language=' + Lampa.Storage.get('language', 'ru');
                var baseurl = Lampa.TMDB.api(tmdburl);
                network.timeout(1000 * 10);
                network["native"](baseurl, function (data) {
                    episodes = data.episodes || [];
                    call(episodes);
                }, function (a, c) {
                    call(episodes);
                });
            } else call(episodes);
        };

        this.watched = function (set) {
            var file_id = Lampa.Utils.hash(object.movie.number_of_seasons ? object.movie.original_name : object.movie.original_title);
            var watched = Lampa.Storage.cache('online_watched_last', 5000, {});
            if (set) {
                if (!watched[file_id]) watched[file_id] = {};
                Lampa.Arrays.extend(watched[file_id], set, true);
                Lampa.Storage.set('online_watched_last', watched);
                this.updateWatched();
            } else {
                return watched[file_id];
            }
        };

        this.updateWatched = function () {
            var watched = this.watched();
            var body = scroll.body().find('.online-prestige-watched .online-prestige-watched__body').empty();
            if (watched) {
                var line = [];
                if (watched.balanser_name) line.push(watched.balanser_name);
                if (watched.voice_name) line.push(watched.voice_name);
                if (watched.season) line.push(Lampa.Lang.translate('torrent_serial_season') + ' ' + watched.season);
                if (watched.episode) line.push(Lampa.Lang.translate('torrent_serial_episode') + ' ' + watched.episode);
                line.forEach(function (n) {
                    body.append('<span>' + n + '</span>');
                });
            } else body.append('<span>' + Lampa.Lang.translate('lampac_no_watch_history') + '</span>');
        };

        this.draw = function (items) {
            var _this8 = this;
            var params = arguments.length > 1 && arguments[1] !== undefined ? arguments[1] : {};
            if (!items.length) return this.empty();
            scroll.clear();
            scroll.append(Lampa.Template.get('lampac_prestige_watched', {}));
            this.updateWatched();
            this.getEpisodes(items[0].season, function (episodes) {
                var viewed = Lampa.Storage.cache('online_view', 5000, []);
                var serial = object.movie.name ? true : false;
                var choice = _this8.getChoice();
                var fully = window.innerWidth > 480;
                var scroll_to_element = false;
                var scroll_to_mark = false;
                items.forEach(function (element, index) {
                    var episode = serial && episodes.length && !params.similars ? episodes.find(function (e) {
                        return e.episode_number == element.episode;
                    }) : false;
                    var episode_num = element.episode || index + 1;
                    var episode_last = choice.episodes_view[element.season];
                    var voice_name = choice.voice_name || (filter_find.voice[0] ? filter_find.voice[0].title : false) || element.voice_name || (serial ? 'Невідомо' : element.text) || 'Невідомо';
                    if (element.quality) {
                        element.qualitys = element.quality;
                        element.quality = Lampa.Arrays.getKeys(element.quality)[0];
                    }
                    Lampa.Arrays.extend(element, {
                        voice_name: voice_name,
                        info: voice_name.length > 60 ? voice_name.substr(0, 60) + '...' : voice_name,
                        quality: '',
                        time: Lampa.Utils.secondsToTime((episode ? episode.runtime : object.movie.runtime) * 60, true)
                    });
                    var hash_timeline = Lampa.Utils.hash(element.season ? [element.season, element.season > 10 ? ':' : '', element.episode, object.movie.original_title].join('') : object.movie.original_title);
                    var hash_behold = Lampa.Utils.hash(element.season ? [element.season, element.season > 10 ? ':' : '', element.episode, object.movie.original_title, element.voice_name].join('') : object.movie.original_title + element.voice_name);
                    var data = {
                        hash_timeline: hash_timeline,
                        hash_behold: hash_behold
                    };
                    var info = [];
                    if (element.season) {
                        element.translate_episode_end = _this8.getLastEpisode(items);
                        element.translate_voice = element.voice_name;
                    }
                    if (element.text && !episode) element.title = element.text;
                    element.timeline = Lampa.Timeline.view(hash_timeline);
                    if (episode) {
                        element.title = episode.name;
                        if (element.info.length < 30 && episode.vote_average) info.push(Lampa.Template.get('lampac_prestige_rate', {
                            rate: parseFloat(episode.vote_average + '').toFixed(1)
                        }, true));
                        if (episode.air_date && fully) info.push(Lampa.Utils.parseTime(episode.air_date).full);
                    } else if (object.movie.release_date && fully) {
                        info.push(Lampa.Utils.parseTime(object.movie.release_date).full);
                    }
                    if (!serial && object.movie.tagline && element.info.length < 30) info.push(object.movie.tagline);
                    if (element.info) info.push(element.info);
                    if (info.length) element.info = info.map(function (i) {
                        return '<span>' + i + '</span>';
                    }).join('<span class="online-prestige-split">●</span>');
                    var html = Lampa.Template.get('lampac_prestige_full', element);
                    var loader = html.find('.online-prestige__loader');
                    var image = html.find('.online-prestige__img');
                    if (!serial) {
                        if (choice.movie_view == hash_behold) scroll_to_element = html;
                    } else if (typeof episode_last !== 'undefined' && episode_last == episode_num) {
                        scroll_to_element = html;
                    }
                    if (serial && !episode) {
                        image.append('<div class="online-prestige__episode-number">' + ('0' + (element.episode || index + 1)).slice(-2) + '</div>');
                        loader.remove();
                    } else if (!serial && ['cub', 'tmdb'].indexOf(object.movie.source || 'tmdb') == -1) loader.remove();
                    else {
                        var img = html.find('img')[0];
                        img.onerror = function () {
                            img.src = './img/img_broken.svg';
                        };
                        img.onload = function () {
                            image.addClass('online-prestige__img--loaded');
                            loader.remove();
                            if (serial) image.append('<div class="online-prestige__episode-number">' + ('0' + (element.episode || index + 1)).slice(-2) + '</div>');
                        };
                        img.src = Lampa.TMDB.image('t/p/w300' + (episode ? episode.still_path : object.movie.backdrop_path));
                        images.push(img);
                    }
                    html.find('.online-prestige__timeline').append(Lampa.Timeline.render(element.timeline));
                    if (viewed.indexOf(hash_behold) !== -1) {
                        scroll_to_mark = html;
                        html.find('.online-prestige__img').append('<div class="online-prestige__viewed">' + Lampa.Template.get('lampac_icon_viewed', {}, true) + '</div>');
                    }
                    element.mark = function () {
                        viewed = Lampa.Storage.cache('online_view', 5000, []);
                        if (viewed.indexOf(hash_behold) == -1) {
                            viewed.push(hash_behold);
                            Lampa.Storage.set('online_view', viewed);
                            if (html.find('.online-prestige__viewed').length == 0) {
                                html.find('.online-prestige__img').append('<div class="online-prestige__viewed">' + Lampa.Template.get('lampac_icon_viewed', {}, true) + '</div>');
                            }
                        }
                        choice = _this8.getChoice();
                        if (!serial) {
                            choice.movie_view = hash_behold;
                        } else {
                            choice.episodes_view[element.season] = episode_num;
                        }
                        _this8.saveChoice(choice);
                        var voice_name_text = choice.voice_name || element.voice_name || element.title;
                        if (voice_name_text.length > 30) voice_name_text = voice_name_text.slice(0, 30) + '...';
                        _this8.watched({
                            balanser: balanser,
                            balanser_name: Lampa.Utils.capitalizeFirstLetter(sources[balanser].name.split(' ')[0]),
                            voice_id: choice.voice_id,
                            voice_name: voice_name_text,
                            episode: element.episode,
                            season: element.season
                        });
                    };
                    element.unmark = function () {
                        viewed = Lampa.Storage.cache('online_view', 5000, []);
                        if (viewed.indexOf(hash_behold) !== -1) {
                            Lampa.Arrays.remove(viewed, hash_behold);
                            Lampa.Storage.set('online_view', viewed);
                            html.find('.online-prestige__viewed').remove();
                        }
                    };
                    element.timeclear = function () {
                        element.timeline.percent = 0;
                        element.timeline.time = 0;
                        element.timeline.duration = 0;
                        Lampa.Timeline.update(element.timeline);
                    };
                    html.on('hover:enter', function () {
                        if (object.movie.id) Lampa.Favorite.add('history', object.movie, 100);
                        if (params.onEnter) params.onEnter(element, html, data);
                    }).on('hover:focus', function (e) {
                        last = e.target;
                        if (params.onFocus) params.onFocus(element, html, data);
                        scroll.update($(e.target), true);
                    });
                    if (params.onRender) params.onRender(element, html, data);
                    _this8.contextMenu({
                        html: html,
                        element: element,
                        onFile: function onFile(call) {
                            if (params.onContextMenu) params.onContextMenu(element, html, data, call);
                        },
                        onClearAllMark: function onClearAllMark() {
                            items.forEach(function (elem) {
                                elem.unmark();
                            });
                        },
                        onClearAllTime: function onClearAllTime() {
                            items.forEach(function (elem) {
                                elem.timeclear();
                            });
                        }
                    });
                    scroll.append(html);
                });
                if (serial && episodes.length > items.length && !params.similars) {
                    var left = episodes.slice(items.length);
                    left.forEach(function (episode) {
                        var info = [];
                        if (episode.vote_average) info.push(Lampa.Template.get('lampac_prestige_rate', {
                            rate: parseFloat(episode.vote_average + '').toFixed(1)
                        }, true));
                        if (episode.air_date) info.push(Lampa.Utils.parseTime(episode.air_date).full);
                        var air = new Date((episode.air_date + '').replace(/-/g, '/'));
                        var now = Date.now();
                        var day = Math.round((air.getTime() - now) / (24 * 60 * 60 * 1000));
                        var txt = Lampa.Lang.translate('full_episode_days_left') + ': ' + day;
                        var html = Lampa.Template.get('lampac_prestige_full', {
                            time: Lampa.Utils.secondsToTime((episode ? episode.runtime : object.movie.runtime) * 60, true),
                            info: info.length ? info.map(function (i) {
                                return '<span>' + i + '</span>';
                            }).join('<span class="online-prestige-split">●</span>') : '',
                            title: episode.name,
                            quality: day > 0 ? txt : ''
                        });
                        var loader = html.find('.online-prestige__loader');
                        var image = html.find('.online-prestige__img');
                        var season = items[0] ? items[0].season : 1;
                        html.find('.online-prestige__timeline').append(Lampa.Timeline.render(Lampa.Timeline.view(Lampa.Utils.hash([season, episode.episode_number, object.movie.original_title].join('')))));
                        var img = html.find('img')[0];
                        if (episode.still_path) {
                            img.onerror = function () {
                                img.src = './img/img_broken.svg';
                            };
                            img.onload = function () {
                                image.addClass('online-prestige__img--loaded');
                                loader.remove();
                                image.append('<div class="online-prestige__episode-number">' + ('0' + episode.episode_number).slice(-2) + '</div>');
                            };
                            img.src = Lampa.TMDB.image('t/p/w300' + episode.still_path);
                            images.push(img);
                        } else {
                            loader.remove();
                            image.append('<div class="online-prestige__episode-number">' + ('0' + episode.episode_number).slice(-2) + '</div>');
                        }
                        html.on('hover:focus', function (e) {
                            last = e.target;
                            scroll.update($(e.target), true);
                        });
                        html.css('opacity', '0.5');
                        scroll.append(html);
                    });
                }
                if (scroll_to_element) {
                    last = scroll_to_element[0];
                } else if (scroll_to_mark) {
                    last = scroll_to_mark[0];
                }
                Lampa.Controller.enable('content');
            });
        };

        this.contextMenu = function (params) {
            params.html.on('hover:long', function () {
                function show(extra) {
                    var enabled = Lampa.Controller.enabled().name;
                    var menu = [];
                    if (Lampa.Platform.is('webos')) {
                        menu.push({
                            title: Lampa.Lang.translate('player_lauch') + ' - Webos',
                            player: 'webos'
                        });
                    }
                    if (Lampa.Platform.is('android')) {
                        menu.push({
                            title: Lampa.Lang.translate('player_lauch') + ' - Android',
                            player: 'android'
                        });
                    }
                    menu.push({
                        title: Lampa.Lang.translate('player_lauch') + ' - Lampa',
                        player: 'lampa'
                    });
                    menu.push({
                        title: Lampa.Lang.translate('lampac_video'),
                        separator: true
                    });
                    menu.push({
                        title: Lampa.Lang.translate('torrent_parser_label_title'),
                        mark: true
                    });
                    menu.push({
                        title: Lampa.Lang.translate('torrent_parser_label_cancel_title'),
                        unmark: true
                    });
                    menu.push({
                        title: Lampa.Lang.translate('time_reset'),
                        timeclear: true
                    });
                    if (extra) {
                        menu.push({
                            title: Lampa.Lang.translate('copy_link'),
                            copylink: true
                        });
                    }
                    menu.push({
                        title: Lampa.Lang.translate('more'),
                        separator: true
                    });
                    if (Lampa.Account.logged() && params.element && typeof params.element.season !== 'undefined' && params.element.translate_voice) {
                        menu.push({
                            title: Lampa.Lang.translate('lampac_voice_subscribe'),
                            subscribe: true
                        });
                    }
                    menu.push({
                        title: Lampa.Lang.translate('lampac_clear_all_marks'),
                        clearallmark: true
                    });
                    menu.push({
                        title: Lampa.Lang.translate('lampac_clear_all_timecodes'),
                        timeclearall: true
                    });
                    Lampa.Select.show({
                        title: Lampa.Lang.translate('title_action'),
                        items: menu,
                        onBack: function onBack() {
                            Lampa.Controller.toggle(enabled);
                        },
                        onSelect: function onSelect(a) {
                            if (a.mark) params.element.mark();
                            if (a.unmark) params.element.unmark();
                            if (a.timeclear) params.element.timeclear();
                            if (a.clearallmark) params.onClearAllMark();
                            if (a.timeclearall) params.onClearAllTime();
                            Lampa.Controller.toggle(enabled);
                            if (a.player) {
                                Lampa.Player.runas(a.player);
                                params.html.trigger('hover:enter');
                            }
                            if (a.copylink) {
                                if (extra.quality) {
                                    var qual = [];
                                    for (var i in extra.quality) {
                                        qual.push({
                                            title: i,
                                            file: extra.quality[i]
                                        });
                                    }
                                    Lampa.Select.show({
                                        title: Lampa.Lang.translate('settings_server_links'),
                                        items: qual,
                                        onBack: function onBack() {
                                            Lampa.Controller.toggle(enabled);
                                        },
                                        onSelect: function onSelect(b) {
                                            Lampa.Utils.copyTextToClipboard(b.file, function () {
                                                Lampa.Noty.show(Lampa.Lang.translate('copy_secuses'));
                                            }, function () {
                                                Lampa.Noty.show(Lampa.Lang.translate('copy_error'));
                                            });
                                        }
                                    });
                                } else {
                                    Lampa.Utils.copyTextToClipboard(extra.file, function () {
                                        Lampa.Noty.show(Lampa.Lang.translate('copy_secuses'));
                                    }, function () {
                                        Lampa.Noty.show(Lampa.Lang.translate('copy_error'));
                                    });
                                }
                            }
                            if (a.subscribe) {
                                Lampa.Account.subscribeToTranslation({
                                    card: object.movie,
                                    season: params.element.season,
                                    episode: params.element.translate_episode_end,
                                    voice: params.element.translate_voice
                                }, function () {
                                    Lampa.Noty.show(Lampa.Lang.translate('lampac_voice_success'));
                                }, function () {
                                    Lampa.Noty.show(Lampa.Lang.translate('lampac_voice_error'));
                                });
                            }
                        }
                    });
                }
                params.onFile(show);
            }).on('hover:focus', function () {
                if (Lampa.Helper) Lampa.Helper.show('online_file', Lampa.Lang.translate('helper_online_file'), params.html);
            });
        };

        this.empty = function () {
            var html = Lampa.Template.get('lampac_does_not_answer', {});
            html.find('.online-empty__buttons').remove();
            html.find('.online-empty__title').text(Lampa.Lang.translate('empty_title_two'));
            html.find('.online-empty__time').text(Lampa.Lang.translate('empty_text'));
            scroll.clear();
            scroll.append(html);
            this.loading(false);
        };

        this.noConnectToServer = function (er) {
            var html = Lampa.Template.get('lampac_does_not_answer', {});
            html.find('.online-empty__buttons').remove();
            html.find('.online-empty__title').text(Lampa.Lang.translate('title_error'));
            html.find('.online-empty__time').text(er && er.accsdb ? er.msg : Lampa.Lang.translate('lampac_does_not_answer_text').replace('{balanser}', sources[balanser] ? sources[balanser].name : (balanser || '')));
            scroll.clear();
            scroll.append(html);
            this.loading(false);
        };

        this.doesNotAnswer = function (er) {
            var _this9 = this;
            this.reset();
            var html = Lampa.Template.get('lampac_does_not_answer', {
                balanser: balanser
            });
            if (er && er.accsdb) html.find('.online-empty__title').text(er.msg);
            var tic = er && er.accsdb ? 10 : 5;
            html.find('.cancel').on('hover:enter', function () {
                clearInterval(balanser_timer);
            });
            html.find('.change').on('hover:enter', function () {
                clearInterval(balanser_timer);
                filter.render().find('.filter--sort').trigger('hover:enter');
            });
            scroll.clear();
            scroll.append(html);
            this.loading(false);
            balanser_timer = setInterval(function () {
                tic--;
                html.find('.timeout').text(tic);
                if (tic == 0) {
                    clearInterval(balanser_timer);
                    var keys = Lampa.Arrays.getKeys(sources);
                    var indx = keys.indexOf(balanser);
                    var next = keys[indx + 1];
                    if (!next) next = keys[0];
                    balanser = next;
                    if (Lampa.Activity.active().activity == _this9.activity) _this9.changeBalanser(balanser);
                }
            }, 1000);
        };

        this.getLastEpisode = function (items) {
            var last_episode = 0;
            items.forEach(function (e) {
                if (typeof e.episode !== 'undefined') last_episode = Math.max(last_episode, parseInt(e.episode));
            });
            return last_episode;
        };

        this.start = function () {
            if (Lampa.Activity.active().activity !== this.activity) return;
            if (!initialized) {
                initialized = true;
                this.initialize();
            }
            Lampa.Background.immediately(Lampa.Utils.cardImgBackgroundBlur(object.movie));
            Lampa.Controller.add('content', {
                toggle: function toggle() {
                    Lampa.Controller.collectionSet(scroll.render(), files.render());
                    Lampa.Controller.collectionFocus(last || false, scroll.render());
                },
                gone: function gone() {
                    clearTimeout(balanser_timer);
                },
                up: function up() {
                    if (Navigator.canmove('up')) {
                        Navigator.move('up');
                    } else Lampa.Controller.toggle('head');
                },
                down: function down() {
                    Navigator.move('down');
                },
                right: function right() {
                    if (Navigator.canmove('right')) Navigator.move('right');
                    else filter.show(Lampa.Lang.translate('title_filter'), 'filter');
                },
                left: function left() {
                    if (Navigator.canmove('left')) Navigator.move('left');
                    else Lampa.Controller.toggle('menu');
                },
                back: this.back.bind(this)
            });
            Lampa.Controller.toggle('content');
        };

        this.render = function () {
            return files.render();
        };

        this.back = function () {
            Lampa.Activity.backward();
        };

        this.pause = function () {};
        this.stop = function () {};

        this.destroy = function () {
            destroyed = true;
            network.clear();
            this.clearImages();
            files.destroy();
            scroll.destroy();
            clearInterval(balanser_timer);
            clearTimeout(life_wait_timer);
            clearTimeout(hub_timer);
            clearTimeout(number_of_requests_timer);
            if (hubConnection) {
                hubConnection.stop();
                hubConnection = null;
            }
        };
    }

    /* =====================================================================
       ШАБЛОНИ, СТИЛІ, ПЕРЕКЛАДИ ТА РЕЄСТРАЦІЯ
       ===================================================================== */

    function resetTemplates() {
        Lampa.Template.add('lampac_prestige_full',
            '<div class="online-prestige online-prestige--full selector">' +
                '<div class="online-prestige__img"><img alt=""><div class="online-prestige__loader"></div></div>' +
                '<div class="online-prestige__body">' +
                    '<div class="online-prestige__head">' +
                        '<div class="online-prestige__title">{title}</div>' +
                        '<div class="online-prestige__time">{time}</div>' +
                    '</div>' +
                    '<div class="online-prestige__timeline"></div>' +
                    '<div class="online-prestige__footer">' +
                        '<div class="online-prestige__info">{info}</div>' +
                        '<div class="online-prestige__quality">{quality}</div>' +
                    '</div>' +
                '</div>' +
            '</div>');

        Lampa.Template.add('lampac_prestige_folder',
            '<div class="online-prestige online-prestige--folder selector">' +
                '<div class="online-prestige__folder">' +
                    '<svg viewBox="0 0 128 112" fill="none" xmlns="http://www.w3.org/2000/svg">' +
                        '<rect y="20" width="128" height="92" rx="13" fill="white"/>' +
                        '<path d="M29.9963 8H98.0037C96.0446 3.3021 91.4079 0 86 0H42C36.5921 0 31.9555 3.3021 29.9963 8Z" fill="white" fill-opacity="0.23"/>' +
                        '<rect x="11" y="8" width="106" height="76" rx="13" fill="white" fill-opacity="0.51"/>' +
                    '</svg>' +
                '</div>' +
                '<div class="online-prestige__body">' +
                    '<div class="online-prestige__head">' +
                        '<div class="online-prestige__title">{title}</div>' +
                        '<div class="online-prestige__time">{time}</div>' +
                    '</div>' +
                    '<div class="online-prestige__footer">' +
                        '<div class="online-prestige__info">{info}</div>' +
                    '</div>' +
                '</div>' +
            '</div>');

        Lampa.Template.add('lampac_prestige_watched',
            '<div class="online-prestige online-prestige-watched selector">' +
                '<div class="online-prestige-watched__icon">' +
                    '<svg width="21" height="21" viewBox="0 0 21 21" fill="none" xmlns="http://www.w3.org/2000/svg">' +
                        '<circle cx="10.5" cy="10.5" r="9" stroke="currentColor" stroke-width="2"/>' +
                        '<path d="M14.8477 10.5628L8.20312 14.399L8.20313 6.72656L14.8477 10.5628Z" fill="currentColor"/>' +
                    '</svg>' +
                '</div>' +
                '<div class="online-prestige-watched__body"></div>' +
            '</div>');

        Lampa.Template.add('lampac_prestige_rate',
            '<div class="online-prestige-rate">' +
                '<svg width="17" height="16" viewBox="0 0 17 16" fill="none" xmlns="http://www.w3.org/2000/svg">' +
                    '<path d="M8.39409 0.192139L10.99 5.30994L16.7882 6.20387L12.5475 10.4277L13.5819 15.9311L8.39409 13.2425L3.20626 15.9311L4.24065 10.4277L0 6.20387L5.79819 5.30994L8.39409 0.192139Z" fill="#fff"/>' +
                '</svg>' +
                '<span>{rate}</span>' +
            '</div>');

        Lampa.Template.add('lampac_icon_viewed',
            '<svg width="21" height="21" viewBox="0 0 21 21" fill="none" xmlns="http://www.w3.org/2000/svg">' +
                '<circle cx="10.5" cy="10.5" r="9" stroke="currentColor" stroke-width="2"/>' +
                '<path d="M6 10.8l3 3 6-6.3" stroke="currentColor" stroke-width="2" fill="none"/>' +
            '</svg>');

        Lampa.Template.add('lampac_content_loading',
            '<div class="online-empty">' +
                '<div class="online-empty__title">#{lampac_loading}</div>' +
            '</div>');

        Lampa.Template.add('lampac_does_not_answer',
            '<div class="online-empty">' +
                '<div class="online-empty__title">#{lampac_balanser_dont_work}</div>' +
                '<div class="online-empty__time">#{lampac_balanser_timeout}</div>' +
                '<div class="online-empty__buttons">' +
                    '<div class="online-empty__button selector cancel">#{cancel}</div>' +
                    '<div class="online-empty__button selector change">#{lampac_change_balanser}</div>' +
                '</div>' +
            '</div>');
    }

    function startPlugin() {
        window.lampac_ua_plugin = true;

        var manifst = {
            type: 'video',
            version: '2.0',
            name: 'UA Online',
            description: 'Онлайн-перегляд: Lampac + українські сайти',
            component: 'lampac_ua'
        };
        Lampa.Manifest.plugins = manifst;

        Lampa.Lang.add({
            lampac_balanser: { ru: 'Источник', uk: 'Джерело', en: 'Source' },
            lampac_loading: { ru: 'Загрузка...', uk: 'Завантаження...', en: 'Loading...' },
            lampac_nolink: { ru: 'Не удалось извлечь ссылку', uk: 'Не вдалося отримати посилання', en: 'Failed to get the link' },
            lampac_no_watch_history: { ru: 'Нет истории просмотра', uk: 'Немає історії перегляду', en: 'No watch history' },
            lampac_video: { ru: 'Видео', uk: 'Відео', en: 'Video' },
            lampac_voice_subscribe: { ru: 'Подписаться на перевод', uk: 'Підписатися на переклад', en: 'Subscribe to translation' },
            lampac_voice_success: { ru: 'Вы успешно подписались', uk: 'Ви успішно підписалися', en: 'Subscribed successfully' },
            lampac_voice_error: { ru: 'Возникла ошибка', uk: 'Виникла помилка', en: 'An error occurred' },
            lampac_clear_all_marks: { ru: 'Очистить все метки', uk: 'Очистити всі мітки', en: 'Clear all marks' },
            lampac_clear_all_timecodes: { ru: 'Очистить все тайм-коды', uk: 'Очистити всі тайм-коди', en: 'Clear all timecodes' },
            lampac_balanser_dont_work: { ru: 'Источник не ответил', uk: 'Джерело не відповіло', en: 'The source did not respond' },
            lampac_balanser_timeout: {
                ru: 'Источник будет переключен автоматически через <span class="timeout">5</span> сек.',
                uk: 'Джерело буде переключено автоматично через <span class="timeout">5</span> сек.',
                en: 'The source will switch automatically in <span class="timeout">5</span> sec.'
            },
            lampac_change_balanser: { ru: 'Изменить источник', uk: 'Змінити джерело', en: 'Change source' },
            lampac_does_not_answer_text: { ru: '{balanser} не отвечает на запрос.', uk: '{balanser} не відповідає на запит.', en: '{balanser} does not respond.' },
            lampac_title_online: { ru: 'Онлайн', uk: 'Онлайн', en: 'Online' }
        });

        Lampa.Template.add('lampac_css', '<style>' + [
            '.online-prestige{position:relative;border-radius:.3em;background-color:rgba(0,0,0,.3);display:flex}',
            '.online-prestige__body{padding:1.2em;line-height:1.3;flex-grow:1;position:relative}',
            '@media screen and (max-width:480px){.online-prestige__body{padding:.8em 1.2em}}',
            '.online-prestige__img{position:relative;width:13em;flex-shrink:0;min-height:8.2em}',
            '.online-prestige__img>img{position:absolute;top:0;left:0;width:100%;height:100%;object-fit:cover;border-radius:.3em;opacity:0;transition:opacity .3s}',
            '.online-prestige__img--loaded>img{opacity:1}',
            '@media screen and (max-width:480px){.online-prestige__img{width:7em;min-height:6em}}',
            '.online-prestige__folder{padding:1em;flex-shrink:0}',
            '.online-prestige__folder>svg{width:4.4em!important;height:4.4em!important}',
            '.online-prestige__viewed{position:absolute;top:1em;left:1em;background:rgba(0,0,0,.45);border-radius:100%;padding:.25em;font-size:.76em}',
            '.online-prestige__viewed>svg{width:1.5em!important;height:1.5em!important}',
            '.online-prestige__episode-number{position:absolute;top:0;left:0;right:0;bottom:0;display:flex;align-items:center;justify-content:center;font-size:2em}',
            '.online-prestige__loader{position:absolute;top:50%;left:50%;width:2em;height:2em;margin-left:-1em;margin-top:-1em;background:url(./img/loader.svg) no-repeat center;background-size:contain}',
            '.online-prestige__head,.online-prestige__footer{display:flex;justify-content:space-between;align-items:center}',
            '.online-prestige__timeline{margin:.8em 0}',
            '.online-prestige__timeline>.time-line{display:block!important}',
            '.online-prestige__title{font-size:1.7em;overflow:hidden;text-overflow:ellipsis;display:-webkit-box;-webkit-line-clamp:1;-webkit-box-orient:vertical}',
            '.online-prestige__time{padding-left:2em}',
            '.online-prestige__info{display:flex;align-items:center}',
            '.online-prestige__info>*{overflow:hidden;text-overflow:ellipsis;display:-webkit-box;-webkit-line-clamp:1;-webkit-box-orient:vertical}',
            '.online-prestige-split{font-size:.8em;margin:0 1em;flex-shrink:0}',
            '.online-prestige.focus::after{content:"";position:absolute;top:-.6em;left:-.6em;right:-.6em;bottom:-.6em;border-radius:.7em;border:solid .3em #fff;z-index:-1;pointer-events:none}',
            '.online-prestige+.online-prestige{margin-top:1.5em}',
            '.online-prestige--folder .online-prestige__footer{margin-top:.8em}',
            '.online-prestige-watched{padding:1em}',
            '.online-prestige-watched__icon>svg{width:1.5em;height:1.5em}',
            '.online-prestige-watched__body{padding-left:1em;padding-top:.1em;display:flex;flex-wrap:wrap}',
            '.online-prestige-watched__body>span+span::before{content:" ● ";vertical-align:top;display:inline-block;margin:0 .5em}',
            '.online-prestige-rate{display:flex;align-items:center}',
            '.online-prestige-rate>svg{width:1.3em!important;height:1.3em!important}',
            '.online-prestige-rate>span{font-weight:600;font-size:1.1em;padding-left:.7em}',
            '.online-empty{line-height:1.4}',
            '.online-empty__title{font-size:1.8em;margin-bottom:.3em}',
            '.online-empty__time{font-size:1.2em;font-weight:300;margin-bottom:1.6em}',
            '.online-empty__buttons{display:flex}',
            '.online-empty__buttons>*+*{margin-left:1em}',
            '.online-empty__button{background:rgba(0,0,0,.3);font-size:1.2em;padding:.5em 1.2em;border-radius:.2em;margin-bottom:2.4em}',
            '.online-empty__button.focus{background:#fff;color:#000}'
        ].join('') + '</style>');
        $('body').append(Lampa.Template.get('lampac_css', {}, true));

        resetTemplates();
        Lampa.Component.add('lampac_ua', component);

        var button = '<div class="full-start__button selector view--online lampac-ua--button" data-subtitle="UA Online">' +
            '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" xmlns="http://www.w3.org/2000/svg">' +
                '<circle cx="12" cy="12" r="10" stroke="currentColor" stroke-width="2"/>' +
                '<path d="M10 8l6 4-6 4V8z" fill="currentColor"/>' +
            '</svg>' +
            '<span>#{lampac_title_online}</span>' +
        '</div>';

        Lampa.Listener.follow('full', function (e) {
            if (e.type == 'complite') {
                var render = e.object.activity.render();
                if (render.find('.lampac-ua--button').length) return;

                var btn = $(Lampa.Lang.translate(button));
                btn.on('hover:enter', function () {
                    resetTemplates();
                    Lampa.Component.add('lampac_ua', component);
                    Lampa.Activity.push({
                        url: '',
                        title: Lampa.Lang.translate('lampac_title_online'),
                        component: 'lampac_ua',
                        search: e.data.movie.title,
                        search_one: e.data.movie.title,
                        search_two: e.data.movie.original_title,
                        movie: e.data.movie,
                        page: 1
                    });
                });
                render.find('.view--torrent').after(btn);
            }
        });
    }

    if (!window.lampac_ua_plugin) startPlugin();
})();
