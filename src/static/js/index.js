/*
 * Copyright (C) 2026-Present ComiCine
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * Section 7 additional terms apply when the work is used under GNU AGPL v3.
 * See ADDITIONAL_TERMS.txt.
 */

/*
   Read the system reduced-motion preference whenever a transition starts, so changing
   the setting in the operating system only affects later interactions.
   shared-ui.js provides the shared helper; fall back to matchMedia when it is unavailable.
   */
function reducedMotion() {
    return window.ComiCineUI && typeof window.ComiCineUI.prefersReducedMotion === 'function'
        ? window.ComiCineUI.prefersReducedMotion()
        : window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/*
   Load portfolio images without affecting the initial view:
   Start loading thumbnails only when switching to the portfolio, so they do not compete for bandwidth.
   Once the portfolio is open, srcset selects the appropriate size.
   */
function loadWorkImages() {
    document.querySelectorAll('.work-img[data-src]').forEach(function (img) {
        var rect = img.getBoundingClientRect();
        var visible = rect.bottom > 0 && rect.top < window.innerHeight;
        img.loading = visible ? 'eager' : 'lazy';
        if (visible) img.fetchPriority = 'high';
        var picture = img.closest('picture');
        if (picture) {
            picture.querySelectorAll('source[data-srcset]').forEach(function (source) {
                source.srcset = source.dataset.srcset;
            });
        }
        if (img.dataset.srcset) img.srcset = img.dataset.srcset;
        img.src = img.dataset.src;
        img.removeAttribute('data-src');
        img.removeAttribute('data-srcset');
    });
}

/*
   Home page scroll transitions:
   - Scroll or swipe down to open the portfolio.
   - Scroll or swipe up to return to the home page.
   */

/* Animation timing constants. */
var ANIM_DELAY = { initialReveal: 200, homeExit: 250, portfolioReveal: 300, staggerStep: 150, reverseExit: 250 };
var STAGGER_BUDGET = 1500; /* Maximum total duration of the staggered portfolio card fade-in, in ms. */

/* The number of portfolio images comes from src/static/portfolio and can vary.
   Reduce the stagger interval as needed so the last image does not take several seconds to appear. */
function staggerStep() {
    var n = workBoxes.length;
    return n > 1 ? Math.min(ANIM_DELAY.staggerStep, STAGGER_BUDGET / (n - 1)) : ANIM_DELAY.staggerStep;
}
var SWIPE_THRESHOLD = 60;
var WHEEL_THRESHOLD = 30;

var homeScreen = document.getElementById('home-screen');
var portfolioScreen = document.getElementById('portfolio');
var portfolioTitle = document.getElementById('port-title');
var homeRevealItems = homeScreen.querySelectorAll('.reveal-item');
var workBoxes = document.querySelectorAll('.work-box');
var heroTitle = document.getElementById('hero-title');
var navLogo = document.getElementById('nav-logo');

document.querySelector('.scroll-hint-inner').addEventListener('click', function(event) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    triggerCapture();
});

/* Portfolio cards are links; Enter/Space must activate the same delegated click action. */
workBoxes.forEach(function(box) {
    box.addEventListener('keydown', function(event) {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        box.click();
    });
});

function setPortfolioPath(replace) {
    var url = new URL('/portfolio', location.href);
    if (location.pathname !== url.pathname || location.hash) {
        history[replace ? 'replaceState' : 'pushState'](null, '', url.pathname + url.search);
    }
}

/* Keep nav-logo hidden; hero-title takes its place. */
if (navLogo) navLogo.classList.add('is-hidden');

heroTitle.addEventListener('click', function() { if (!isOnHome) reverseToHome(); });

var isOnHome = true;
var isTransitioning = false;
var animSeq = 0; // Increment for each animation so pending timers from older animations can be ignored.
var touchStartY = 0;

/*
 * Scroll down: the hero logo flies into the navigation and remains the visible logo.
 * Scroll up: hide nav-logo, fly the same ComiCine logo back to the center.
 */

/*
   The flight is transform-only. Animating left/top forced the browser to lay out and repaint
   the 6rem text on every frame, which stuttered badly; the hero keeps left/top at 50% and the
   transform carries both the offset and the scale, so the compositor can run the whole flight.
   Percent translates are avoided too: px values interpolate cleanly between the two states.
 */
function heroHomeTransform() {
    var width = heroTitle.offsetWidth;
    var height = heroTitle.offsetHeight;
    return {
        width: width,
        height: height,
        value: 'translate(' + (-width / 2) + 'px, ' + (-height / 2) + 'px) scale(1)'
    };
}

function heroNavTransform(home) {
    var navRect = navLogo.getBoundingClientRect();
    var scale = navRect.width / home.width;
    var width = window.innerWidth;
    var height = window.innerHeight;
    var left = navRect.left + navRect.width / 2 - width / 2 - home.width / 2;
    var top = navRect.top + navRect.height / 2 - height / 2 - home.height / 2;
    return 'translate(' + left + 'px, ' + top + 'px) scale(' + scale + ')';
}

function morphHeroToNav() {
    if (!heroTitle) return;
    var seq = animSeq;
    var home = heroHomeTransform();
    var nav = heroNavTransform(home);
    if (reducedMotion()) {
        heroTitle.classList.add('flying');
        heroTitle.style.transform = nav;
        heroTitle.classList.remove('hero-closed');
        return;
    }
    // Disable clicks while the logo is moving into the navigation.
    heroTitle.classList.add('hero-closed');
    // Fly to the upper-left after 233ms.
    setTimeout(function() {
        if (seq !== animSeq) return;
        // Pin the start position, flush it, then hand the change to the transform transition.
        heroTitle.style.transition = 'none';
        heroTitle.style.transform = home.value;
        void heroTitle.offsetWidth;
        heroTitle.classList.add('flying');
        heroTitle.style.transition = '';
        heroTitle.style.transform = nav;
        setTimeout(function() {
            if (seq !== animSeq) return;
            heroTitle.classList.remove('hero-closed');
        }, 267);
    }, 233);
}

function morphHeroBack() {
    if (!heroTitle) return;
    var seq = animSeq;
    navLogo.onclick = null;
    navLogo.classList.add('is-hidden');
    // Restore visibility first: a direct visit to /portfolio hides the hero, and its layout
    // width is zero while display:none, which would break the return geometry.
    heroTitle.style.display = '';
    heroTitle.style.opacity = '';
    var home = heroHomeTransform();
    if (reducedMotion()) {
        heroTitle.classList.remove('flying', 'hero-closed');
        heroTitle.style.transform = home.value;
        return;
    }
    heroTitle.classList.add('flying');
    heroTitle.classList.remove('hero-closed');
    void heroTitle.offsetWidth;
    heroTitle.style.transform = home.value;
    setTimeout(function() {
        if (seq !== animSeq) return;
        heroTitle.classList.remove('flying');
        // Drop the inline transform under transition:none so the CSS centering takes over
        // again (it adapts to viewport changes); both states are visually identical.
        heroTitle.style.transition = 'none';
        heroTitle.style.transform = '';
        void heroTitle.offsetWidth;
        heroTitle.style.transition = '';
        // reverseToHome resets isTransitioning and isOnHome in the required order.
    }, 267);
}

function showPortfolio() {
    // hero-title has reached the navigation and stays there as the logo.
    var seq = animSeq;
    portfolioScreen.scrollTop = 0; // Start at the top so no previous scroll momentum remains.
    homeScreen.style.display = 'none';
    portfolioScreen.style.visibility = 'visible';
    portfolioScreen.style.opacity = '1';
    loadWorkImages();
    // Use a dedicated path when scrolling down to the portfolio.
    setPortfolioPath(false);

    if (reducedMotion()) {
        // Reveal the title and every card in the same frame, without staggered timers.
        portfolioTitle.classList.add('show');
        workBoxes.forEach(function(box) { box.classList.add('show'); });
        isOnHome = false;
        isTransitioning = false;
        return;
    }

    setTimeout(function() {
        if (seq !== animSeq) return;
        portfolioTitle.classList.add('show');
        workBoxes.forEach(function(box, index) {
            setTimeout(function() {
                if (seq !== animSeq) return;
                box.classList.add('show');
            }, index * staggerStep());
        });
        isOnHome = false;
        isTransitioning = false;
    }, ANIM_DELAY.portfolioReveal);
}

function triggerCapture() {
    if (isTransitioning || !isOnHome) return;
    isTransitioning = true;
    animSeq++;
    var seq = animSeq;
    document.querySelector('.scroll-hint').style.display = 'none';
    homeRevealItems.forEach(function(item) {
        item.classList.remove('show');
        item.classList.add('exit-up');
    });
    morphHeroToNav();
    if (reducedMotion()) {
        // Switch immediately; animSeq has already invalidated pending timers from older animations.
        showPortfolio();
        return;
    }
    setTimeout(function() {
        if (seq !== animSeq) return;
        showPortfolio();
    }, 533);
}

/* Direct visits to /portfolio skip the scroll transition and show the portfolio immediately.
   Keep the existing staggered fade-in for work-box cards. */
function showPortfolioDirect() {
    if (isTransitioning) return;
    isTransitioning = true;
    animSeq++;
    var seq = animSeq;
    // Hide the home screen and hero title without the flight animation.
    portfolioScreen.scrollTop = 0;
    homeScreen.style.display = 'none';
    if (heroTitle) heroTitle.style.display = 'none';
    if (navLogo) {
        navLogo.classList.remove('is-hidden');
        navLogo.onclick = function(e) { e.preventDefault(); reverseToHome(); };
    }
    portfolioScreen.style.visibility = 'visible';
    portfolioScreen.style.opacity = '1';
    loadWorkImages();
    if (reducedMotion()) {
        // Skip the staggered entrance and show the finished portfolio in the same frame.
        portfolioTitle.classList.add('show');
        workBoxes.forEach(function(box) { box.classList.add('show'); });
        isOnHome = false;
        isTransitioning = false;
        return;
    }
    setTimeout(function() {
        if (seq !== animSeq) return;
        portfolioTitle.classList.add('show');
        workBoxes.forEach(function(box, index) {
            setTimeout(function() {
                if (seq !== animSeq) return;
                box.classList.add('show');
            }, index * staggerStep());
        });
        isOnHome = false;
        isTransitioning = false;
    }, ANIM_DELAY.portfolioReveal);
}

function resetHomeItems() {
    document.querySelector('.scroll-hint').style.display = '';
    if (reducedMotion()) {
        // Apply the revealed state directly, without a forced reflow or a queued frame.
        homeRevealItems.forEach(function(item) {
            item.classList.remove('from-top', 'exit-up');
            item.classList.add('show');
        });
        return;
    }
    homeRevealItems.forEach(function(item) {
        item.classList.remove('exit-up', 'show');
        item.classList.add('from-top');
    });
    void homeScreen.offsetWidth;
    requestAnimationFrame(function() {
        homeRevealItems.forEach(function(item) {
            item.classList.remove('from-top');
            item.classList.add('show');
        });
    });
}

function reverseToHome() {
    if (isOnHome || isTransitioning || portfolioScreen.scrollTop > 10) return;
    isTransitioning = true;
    animSeq++;
    var seq = animSeq;
    if (reducedMotion()) {
        // Restore the home view and the centered hero in the same frame; no exit timer is scheduled.
        morphHeroBack();
        portfolioScreen.style.visibility = 'hidden';
        portfolioScreen.style.opacity = '0';
        portfolioScreen.classList.remove('portfolio-exit');
        document.querySelectorAll('.work-box, #port-title').forEach(function(item) { item.classList.remove('show'); });
        homeScreen.style.display = 'flex';
        resetHomeItems();
        isOnHome = true;
        isTransitioning = false;
        // Normalize the URL to the root when returning home.
        if (location.pathname === '/portfolio' || location.hash) history.replaceState(null, '', '/' + location.search);
        return;
    }
    portfolioScreen.classList.add('portfolio-exit');
    morphHeroBack();
    // Align with morphHeroBack removing flying after 400ms to avoid an inconsistent intermediate state.
    setTimeout(function() {
        if (seq !== animSeq) return;
        portfolioScreen.style.visibility = 'hidden';
        portfolioScreen.style.opacity = '0';
        portfolioScreen.classList.remove('portfolio-exit');
        document.querySelectorAll('.work-box, #port-title').forEach(function(item) { item.classList.remove('show'); });
        homeScreen.style.display = 'flex';
        void homeScreen.offsetWidth;
        resetHomeItems();
        isOnHome = true;
        isTransitioning = false;
        // Normalize the URL to the root when returning home.
        if (location.pathname === '/portfolio' || location.hash) history.replaceState(null, '', '/' + location.search);
    }, Math.max(ANIM_DELAY.reverseExit, 400));
}

/* Listen for mouse wheel input. */
window.addEventListener('wheel', function(event) {
    // Consume wheel events during transitions so trackpad momentum cannot keep scrolling the portfolio.
    if (isTransitioning) { event.preventDefault(); return; }
    if (event.deltaY > WHEEL_THRESHOLD && isOnHome) { event.preventDefault(); triggerCapture(); return; }
    if (event.deltaY < -WHEEL_THRESHOLD && !isOnHome && portfolioScreen.scrollTop <= 0) { event.preventDefault(); reverseToHome(); }
}, { passive: false });

/* Listen for touch swipes. */
document.addEventListener('touchstart', function(event) {
    touchStartY = event.touches[0].clientY;
}, { passive: true });

document.addEventListener('touchend', function(event) {
    if (isTransitioning) return;
    var swipeDistance = touchStartY - event.changedTouches[0].clientY;
    if (isOnHome && swipeDistance > SWIPE_THRESHOLD) { triggerCapture(); return; }
    if (!isOnHome && swipeDistance < -SWIPE_THRESHOLD && portfolioScreen.scrollTop <= 0) { reverseToHome(); }
}, { passive: true });

/* Keep the page in sync with the URL when navigating backward or forward. */
window.addEventListener('popstate', function() {
    if (location.pathname === '/portfolio' || location.hash === '#portfolio') {
        if (isOnHome && !isTransitioning) showPortfolioDirect();
    } else {
        if (!isOnHome && !isTransitioning) reverseToHome();
    }
});


/* Fly in the title, then fade in the arrows in sequence. */
if (reducedMotion()) {
    // Put the first screen in its final state immediately; no entrance timers are scheduled.
    heroTitle.classList.add('visible');
    document.querySelectorAll('.scroll-hint.reveal-item').forEach(function(el) {
        el.classList.add('show');
    });
} else {
    setTimeout(function() {
        heroTitle.classList.add('visible');
    }, 200);
    setTimeout(function() {
        document.querySelectorAll('.scroll-hint.reveal-item').forEach(function(el) {
            el.classList.add('show');
        });
    }, 500);
}

/* Show the portfolio on direct visits to its path; continue supporting legacy hash links. */
if (location.pathname === '/portfolio' || location.hash === '#portfolio') {
    if (location.hash === '#portfolio') history.replaceState(null, '', '/portfolio' + location.search);
    if (reducedMotion()) {
        // The portfolio is a static state under reduced motion, so show it without the entrance delay.
        showPortfolioDirect();
    } else {
        setTimeout(function() { showPortfolioDirect(); }, 100);
    }
}
