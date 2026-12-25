const FormData = require("form-data");
const axios = require("axios");
const { basename } = require("path");
const isUrl = require("is-url");
const simpleOAuth2 = require("simple-oauth2");
const pkg = require("../package.json");
const url = require("url");

const defaultAssetsNumberPerPage = 50;

/**
 * Serialises an object into a sorted, URL-encoded query string.
 * Arrays repeat the key, undefined values are skipped and null values are written as a bare key.
 * @param {Object} data - The values to serialise.
 * @return {string} - The query string without a leading "?".
 */
function stringifyQuery(data) {
  return Object.keys(data)
    .sort()
    .reduce((pairs, key) => {
      const value = data[key];
      if (value === undefined) return pairs;

      const encodedKey = encodeURIComponent(key);

      (Array.isArray(value) ? value : [value]).forEach(item => {
        pairs.push(item === null ? encodedKey : `${encodedKey}=${encodeURIComponent(item)}`);
      });
      return pairs;
    }, [])
    .join("&");
}

/**
 * Joins the base URL and a path, with a trailing slash and an optional query string.
 * @param {string} base - The base URL.
 * @param {string} path - The path to append.
 * @param {string} [query] - An optional query string without a leading "?".
 * @return {string} - The joined URL.
 */
function buildURL(base, path, query) {
  const joined = `${base.replace(/\/+$/, "")}/${path.replace(/^\/+/, "").replace(/\/+$/, "")}/`;

  return query ? `${joined}?${query}` : joined;
}

/**
 * Rejects the request.
 * @return {Promise} error - Returns a Promise with the details for the wrong request.
 */
function rejectValidation(module, param) {
  return Promise.reject({
    status: 0,
    message: `The ${module} ${param} is not valid or it was not specified properly`
  });
}

/**
 * @classdesc Represents an API call.
 * @class
 * @abstract
 */
class APICall {
  /**
   * Create a APICall.
   * @constructor
   * @param {string} baseURL - A string with the base URL for account.
   * @param {string} httpsAgent - A https agent.
   * @param {string} httpAgent - A http agent.
   * @param {string} token - Optional OAuth2 access token
   * @param {Object} [data={}] - An object containing the query parameters.
   */
  constructor(baseURL, httpsAgent, httpAgent, token) {
    if (!isUrl(baseURL)) throw new Error("The base URL provided is not valid");

    this.baseURL = baseURL;
    this.httpsAgent = httpsAgent;
    this.httpAgent = httpAgent;
    this.token = token;
  }

  /**
   * Fetch the information from the API.
   * @return {Promise} - Returns a Promise that, when fulfilled, will either return an JSON Object with the requested
   * data or an Error with the problem.
   */
  async send(method, url, data = {}) {
    let callURL = buildURL(this.baseURL, url);

    if (!this.token && !this.permanentToken) {
      throw new Error("No token found");
    }

    const headers = {
      'User-Agent': "bynder-js-sdk/" + pkg.version
    };

    if (this.permanentToken) {
      headers["Authorization"] = "Bearer " + this.permanentToken;
    } else {
      this.token = await (this.token.expired()
        ? this.token.refresh()
        : Promise.resolve(this.token));

      headers["Authorization"] = "Bearer " + this.token.token.access_token;
    }

    let body = "";

    if (method === "POST") {
      headers["Content-Type"] = "application/x-www-form-urlencoded";

      body = stringifyQuery(data);
    } else if (Object.keys(data).length && data.constructor === Object) {
      callURL = buildURL(this.baseURL, url, stringifyQuery(data));
    }

    return axios(callURL, {
      httpsAgent: this.httpsAgent,
      httpAgent: this.httpAgent,
      method,
      data: body,
      headers
    }).then(response => {
      if (response.status >= 400) {
        // check for 4XX, 5XX, wtv
        return Promise.reject({
          status: response.status,
          message: response.statusText,
          body: response.data
        });
      }
      if (response.status >= 200 && response.status <= 202) {
        return response.data;
      }
      return {};
    });
  }
}

const bodyTypes = {
  BUFFER: "BUFFER",
  BLOB: "BLOB",
  STREAM: "STREAM",
  /**
   * @param {Object} body - The file body whose type we need to determine
   * @return {string} One of bodyTypes.BUFFER, bodyTypes.BLOB, bodyTypes.STREAM
   */
  get: body => {
    if (typeof Buffer !== "undefined" && Buffer.isBuffer(body)) {
      return bodyTypes.BUFFER;
    }
    if (
      typeof window !== "undefined" &&
      window.Blob &&
      body instanceof window.Blob
    ) {
      return bodyTypes.BLOB;
    }
    if (typeof body.read === "function") {
      return bodyTypes.STREAM;
    }
    return null;
  }
};

/**
 * @return {number} length - The amount of data that can be read from the file
 */

function getLength(file) {
  const { body, length } = file;
  const bodyType = bodyTypes.get(body);
  if (bodyType === bodyTypes.BUFFER) {
    return body.length;
  }
  if (bodyType === bodyTypes.BLOB) {
    return body.size;
  }
  return length;
}

/**
 * @classdesc Represents the Bynder SDK. It allows the user to make every call to the API with a single function.
 * @class
 */
class Bynder {
  /**
   * Create Bynder SDK.
   * @constructor
   * @param {String} options.baseURL - The URL with the account domain.
   * @param {String} options.httpsAgent - The https agent.
   * @param {String} options.httpAgent - The http agent.
   * @param {String} options.clientId -- OAuth2 client id
   * @param {String} options.clientSecret -- OAuth2 client secret
   * @param
   * @param {Object} options - An object containing the consumer keys, access keys and the base URL.
   */
  constructor(options) {
    this.options = options;
    this.baseURL = options.baseURL;
    this.redirectUri = options.redirectUri;

    this.api = new APICall(
      options.baseURL,
      options.httpsAgent,
      options.httpAgent
    );

    if (typeof options.permanentToken === "string") {
      this.api.permanentToken = options.permanentToken;
      return;
    }

    const oauthBaseUrl = url.resolve(options.baseURL, "/v6/authentication/");

    this.oauth2 = simpleOAuth2.create({
      client: {
        id: options.clientId,
        secret: options.clientSecret
      },
      auth: {
        tokenHost: oauthBaseUrl,
        tokenPath: "oauth2/token",
        revokePath: "oauth2/revoke",
        authorizeHost: oauthBaseUrl,
        authorizePath: "oauth2/auth"
      }
    });

    if (options.token) {
      if (typeof options.token.access_token !== "string") {
        throw new Error(
          "Invalid token format: " + JSON.stringify(options.token, null, 2)
        );
      }
      this.api.token = this.oauth2.accessToken.create(options.token);
    }
  }

  /**
   * Builds OAuth2 authorization URL.
   * @return {String} Authorization URL
   */
  makeAuthorizationURL(state, scope) {
    return this.oauth2.authorizationCode.authorizeURL({
      redirect_uri: this.redirectUri,
      scope: scope,
      state: state
    });
  }

  /**
   * Gets OAuth2 access token from authorization code
   * @param {String} code - One time authorization code
   * @return {String} access token
   */
  getToken(code) {
    const tokenConfig = {
      code: code,
      redirect_uri: this.redirectUri
    };

    return this.oauth2.authorizationCode.getToken(tokenConfig).then(result => {
      const token = this.oauth2.accessToken.create(result);
      this.api.token = token;
      return token;
    });
  }

  /**
   * Gets OAuth2 access token via client credentials grant type
   * @return {String} access token 
   */
  getTokenClientCredentials() {
    return this.oauth2.clientCredentials.getToken().then(result => {
      const token = this.oauth2.accessToken.create(result);
      this.api.token = token;
      return token;
    });
  }

  /**
   * Get all the smartfilters.
   * @see {@link https://bynder.docs.apiary.io/#reference/smartfilters/smartfilters-operations/retrieve-smartfilters|API Call}
   * @return {Promise} Smartfilters - Returns a Promise that, when fulfilled, will either return an Array with the
   * smartfilters or an Error with the problem.
   */
  getSmartfilters() {
    return this.api.send("GET", "v4/smartfilters/");
  }

  /**
   * Login to retrieve OAuth credentials.
   * @see {@link https://bynder.docs.apiary.io/#reference/users/-deprecated-login-a-user-operations/login-a-user|API Call}
   * @param {Object} params={} - An object containing the credentials with which the user intends to login.
   * @param {String} params.username - The username of the user.
   * @param {String} params.password - The password of the user.
   * @param {String} params.consumerId - The consumerId of the user.
   * @return {Promise} Credentials - Returns a Promise that, when fulfilled, will either return an Object with the
   * OAuth credentials for login or an Error with the problem.
   */
  userLogin(params) {
    if (!params.username || !params.password || !params.consumerId) {
      return rejectValidation(
        "authentication",
        "username, password or consumerId"
      );
    }

    return this.api.send("POST", "v4/users/login/", params);
  }

  /**
   * Get the assets according to the parameters provided.
   * @see {@link http://docs.bynder.apiary.io/#reference/assets/asset-operations/retrieve-assets|API Call}
   * @param {Object} [params={}] - An object containing the parameters accepted by the API to narrow the query.
   * @return {Promise} Assets - Returns a Promise that, when fulfilled, will either return an Array with the assets or
   * an Error with the problem.
   */
  getMediaList(params = {}) {
    return this.api.send("GET", "v4/media/", {
      ...params,
      count: false,
      ...(Array.isArray(params.propertyOptionId)
        ? params.propertyOptionId.join(",")
        : {})
    });
  }

  /**
   * Get the assets information according to the id provided.
   * @see {@link http://docs.bynder.apiary.io/#reference/assets/specific-asset-operations/retrieve-specific-asset|API Call}
   * @param {Object} params - An object containing the id and the version of the desired asset.
   * @param {String} params.id - The id of the desired asset.
   * @param {Boolean} [params.versions] - Whether to include info about the different asset versions.
   * @return {Promise} Asset - Returns a Promise that, when fulfilled, will either return an Object with the asset or
   * an Error with the problem.
   */
  getMediaInfo({ id, ...options } = {}) {
    if (!id) {
      return rejectValidation("media", "id");
    }

    return this.api.send("GET", `v4/media/${id}/`, options);
  }

  /**
   * Get all the assets starting from the page provided (1 by default) and incrementing according to the offset given.
   * @see {@link http://docs.bynder.apiary.io/#reference/assets/asset-operations/retrieve-assets|API Call}
   * @param {Object} [params={}] - An object containing the parameters accepted by the API to narrow the query.
   * @return {Promise} Assets - Returns a Promise that, when fulfilled, will either return an Array with all the
   * assets or an Error with the problem.
   */
  getAllMediaItems(params = {}) {
    const recursiveGetAssets = (_params, assets) => {
      let queryAssets = assets;
      const params = { ..._params };
      params.page = !params.page ? 1 : params.page;
      params.limit = !params.limit ? defaultAssetsNumberPerPage : params.limit;

      return this.getMediaList(params)
        .then(data => {
          queryAssets = assets.concat(data);
          if (data && data.length === params.limit) {
            // If the results page is full it means another one might exist
            params.page += 1;
            return recursiveGetAssets(params, queryAssets);
          }
          return queryAssets;
        })
        .catch(error => {
          return error;
        });
    };

    return recursiveGetAssets(params, []);
  }

  /**
   * Get the assets total according to the parameters provided.
   * @see {@link http://docs.bynder.apiary.io/#reference/assets/asset-operations/retrieve-assets|API Call}
   * @param {Object} [params={}] - An object containing the parameters accepted by the API to narrow the query.
   * @return {Promise} Number - Returns a Promise that, when fulfilled, will either return the number of assets
   * fitting the query or an Error with the problem.
   */
  getMediaTotal(params = {}) {
    const parametersObject = Object.assign({}, params, { count: true });
    if (Array.isArray(parametersObject.propertyOptionId)) {
      parametersObject.propertyOptionId = parametersObject.propertyOptionId.join();
    }
    return this.api.send("GET", "v4/media/", parametersObject).then(data => {
      return data.count.total;
    });
  }

  /**
   * Edit an existing asset with the information provided.
   * @see {@link http://docs.bynder.apiary.io/#reference/assets/specific-asset-operations/modify-asset|API Call}
   * @param {Object} params={} - An object containing the parameters accepted by the API to change in the asset.
   * @param {String} params.id - The id of the desired asset.
   * @return {Promise} Object - Returns a Promise that, when fulfilled, will either return an empty Object in
   * case it's successful or an Error with the problem.
   */
  editMedia(params = {}) {
    if (!params.id) {
      return rejectValidation("media", "id");
    }
    return this.api.send("POST", "v4/media/", params);
  }

  /**
   * Delete an existing asset.
   * @see {@link http://docs.bynder.apiary.io/#reference/assets/specific-asset-operations/delete-asset|API Call}
   * @param {Object} params={} - An object containing the id of the asset to be deleted.
   * @param {String} params.id - The id of the asset.
   * @return {Promise} Object - Returns a Promise that, when fulfilled, will either return an empty Object in
   * case it's successful or an Error with the problem.
   */
  deleteMedia({ id }) {
    if (!id) {
      return rejectValidation("media", "id");
    }
    return this.api.send("DELETE", `v4/media/${id}/`);
  }

  /**
   * Get all the metaproperties
   * @see {@link http://docs.bynder.apiary.io/#reference/metaproperties/retrieve-metaproperties|API Call}
   * @param {Object} params={} - An object containing the parameters accepted by the API to narrow the query.
   * @return {Promise} Metaproperties - Returns a Promise that, when fulfilled, will either return an Array with the
   * metaproperties or an Error with the problem.
   */
  getMetaproperties(params = {}) {
    return this.api.send("GET", "v4/metaproperties/", params).then(data => {
      return Object.keys(data).map(metaproperty => {
        return data[metaproperty];
      });
    });
  }

  /**
   * Get the metaproperty information according to the id provided.
   * @see {@link http://docs.bynder.apiary.io/#reference/metaproperties/specific-metaproperty-operations/retrieve-specific-metaproperty|API Call}
   * @param {Object} params={} - An object containing the id of the desired metaproperty.
   * @param {String} params.id - The id of the desired metaproperty.
   * @return {Promise} Metaproperty - Returns a Promise that, when fulfilled, will either return an Object with the
   * metaproperty or an Error with the problem.
   */
  getMetaproperty({ id } = {}) {
    if (!id) {
      return rejectValidation("metaproperty", "id");
    }
    return this.api.send("GET", `v4/metaproperties/${id}/`);
  }

  /**
   * Save a new metaproperty in the information provided.
   * @see {@link http://docs.bynder.apiary.io/#reference/metaproperties/metaproperty-operations/create-metaproperty|API Call}
   * @param {Object} object={} - An object containing the data of the new metaproperty.
   * @return {Promise} Object - Returns a Promise that, when fulfilled, will either return an empty Object in
   * case it's successful or an Error with the problem.
   */
  saveNewMetaproperty(params = {}) {
    return this.api.send("POST", "v4/metaproperties/", {
      data: JSON.stringify(params)
    });
    // The API requires an object with the query content stringified inside
  }

  /**
   * Modify new metaproperty with the information provided.
   * @see {@link https://bynder.docs.apiary.io/#reference/metaproperties/specific-metaproperty-operations/modify-metaproperty|API Call}
   * @param {Object} object={} - An object containing the data of the metaproperty.
   * @param {String} params.id - The id of the desired metaproperty.
   * @return {Promise} Object - Returns a Promise that, when fulfilled, will either return an empty Object in
   * case it's successful or an Error with the problem.
   */
  editMetaproperty({ id, ...params } = {}) {
    if (!id) {
      return rejectValidation("metaproperty", "id");
    }
    return this.api.send("POST", `v4/metaproperties/${id}/`, {
      data: JSON.stringify(params)
    });
    // The API requires an object with the query content stringified inside
  }

  /**
   * Delete the metaproperty with the provided id.
   * @see {@link http://docs.bynder.apiary.io/#reference/metaproperties/delete-metaproperty|API Call}
   * @param {Object} object={} - An object containing the id of the metaproperty to be deleted.
   * @param {String} object.id - The id of the metaproperty.
   * @return {Promise} Object - Returns a Promise that, when fulfilled, will either return an empty Object in
   * case it's successful or an Error with the problem.
   */
  deleteMetaproperty({ id } = {}) {
    if (!id) {
      return rejectValidation("metaproperty", "id");
    }
    return this.api.send("DELETE", `v4/metaproperties/${id}/`);
  }

  /**
   * Add an option of metaproperty
   * @see {@link http://docs.bynder.apiary.io/#reference/metaproperties/specific-metaproperty-operations/create-metaproperty-option|API Call}
   * @param {Object} params={} - An object containing the id of the desired metaproperty.
   * @param {String} params.id - The id of the desired metaproperty.
   * @param {String} params.name - The name of the desired metaproperty.
   * @return {Promise} Response - Returns a Promise that, when fulfilled, will either return an Object with the
   * response or an Error with the problem.
   */
  saveNewMetapropertyOption({ id, ...params } = {}) {
    if (!id || !params.name) {
      return rejectValidation("metaproperty option", "id or name");
    }

    return this.api.send("POST", `v4/metaproperties/${id}/options/`, {
      data: JSON.stringify(params)
    });
  }

  /**
   * modify an option of metaproperty
   * @see {@link http://docs.bynder.apiary.io/#reference/metaproperties/specific-metaproperty-operations/modify-metaproperty-option|API Call}
   * @param {Object} params={} - An object containing the id of the desired metaproperty.
   * @param {String} params.id - The id of the desired metaproperty.
   * @param {String} params.optionId - The id of the desired option.
   * @param {String} params.name - The id of the desired metaproperty.
   * @return {Promise} Response - Returns a Promise that, when fulfilled, will either return an Object with the
   * response or an Error with the problem.
   */
  editMetapropertyOption({ id, ...params } = {}) {
    if (!id || !params.optionId) {
      return rejectValidation("metaproperty option", "id or optionId");
    }

    return this.api.send(
      "POST",
      `v4/metaproperties/${id}/options/${params.optionId}/`,
      { data: JSON.stringify(params) }
    );
  }

  /**
   * delete an option of metaproperty
   * @see {@link http://docs.bynder.apiary.io/#reference/metaproperties/specific-metaproperty-operations/delete-metaproperty-option|API Call}
   * @param {Object} params={} - An object containing the id of the desired metaproperty.
   * @param {String} params.id - The id of the desired metaproperty.
   * @param {String} params.optionId - The id of the desired option.
   * @param {String} params.name - The id of the desired metaproperty.
   * @return {Promise} Response - Returns a Promise that, when fulfilled, will either return an Object with the
   * response or an Error with the problem.
   */
  deleteMetapropertyOption({ id, optionId }) {
    if (!id || !optionId) {
      return rejectValidation("metaproperty option", "id or optionId");
    }
    return this.api.send(
      "DELETE",
      `v4/metaproperties/${id}/options/${optionId}/`
    );
  }

  /**
   * Get the assets usage information according to the id provided.
   * @see {@link https://bynder.docs.apiary.io/#reference/asset-usage/asset-usage-operations/retrieve-asset-usage|API Call}
   * @param {Object} queryObject - An object containing the id of the desired asset.
   * @param {String} queryObject.id - The id of the desired asset to retrieve usage for.
   * @return {Promise} Asset Usage - Returns a Promise that, when fulfilled, will either return an Object with
   * the asset usage or an Error with the problem.
   */
  getAssetUsage(queryObject) {
    if (!queryObject.id) {
      return rejectValidation("asset usage", "id");
    }

    const request = this.api.send(
      'GET',
      '/media/usage/',
      { asset_id: queryObject.id },
    );
    return request;
  }

  /**
   * Create a usage for an asset according to the provided query object.
   * @see {@link https://bynder.docs.apiary.io/#reference/asset-usage/asset-usage-operations/create-asset-usage|API Call}
   * @param {Object} queryObject - An object containing the properties for the desired asset usage.
   * @param {String} queryObject.id - The id of the desired asset to create a usage for.
   * @param {String} queryObject.integration_id - The id of the desired integration to add.
   * @param {String} queryObject.timestamp - Datetime. ISO8601 format: yyyy-mm-ddThh:mm:ssZ.
   * @param {String} queryObject.uri - Location. Example: /hippo/first_post.
   * @param {String} queryObject.additional - Additional information. Example: Usage description.
   * @return {Promise} Asset usage - Returns a Promise that, when fulfilled, will either return an Object with
   * the asset usage or an Error with the problem.
   */
  saveNewAssetUsage(queryObject) {
    if (!queryObject.id) {
      return rejectValidation("asset usage", "id");
    }
    if (!queryObject.integration_id) {
      return rejectValidation("asset usage", "integration_id");
    }

    const request = this.api.send(
      'POST',
      '/media/usage/',
      {
        asset_id: queryObject.id,
        integration_id: queryObject.integration_id,
        timestamp: queryObject.timestamp || null,
        uri: queryObject.uri || null,
        additional: queryObject.additional || null
      }
    );
    return request;
  }

  /**
   * Deletes an asset usage based on the provided asset and integration ids.
   * @see {@link https://bynder.docs.apiary.io/#reference/asset-usage/asset-usage-operations/delete-asset-usage|API Call}
   * @param {Object} queryObject - An object containing the id of the desired asset.
   * @param {String} queryObject.id - The id of the desired asset to retrieve usage for.
   * @param {String} queryObject.integration_id - The id of the desired integration to delete.
   * @param {String} queryObject.uri - Location. Example: /hippo/first_post.
   * @return {Promise} Asset Usage - Returns a Promise that, when fulfilled, will either return an Object with
   * the asset usage or an Error with the problem.
   */
  deleteAssetUsage(queryObject) {
    if (!queryObject.id) {
      return rejectValidation("asset usage", "id");
    }
    if (!queryObject.integration_id) {
      return rejectValidation("asset usage", "integration_id");
    }

    const request = this.api.send(
      'DELETE',
      '/media/usage/',
      {
        asset_id: queryObject.id,
        integration_id: queryObject.integration_id,
        uri: queryObject.uri || null
      }
    );

    return request;
  }

  /**
   * Get all the tags
   * @see {@link http://docs.bynder.apiary.io/#reference/tags/tags-access/retrieve-entry-point|API Call}
   * @param {Object} [params={}] - An object containing the parameters accepted by the API to narrow the query.
   * @return {Promise} Tags - Returns a Promise that, when fulfilled, will either return an Array with the
   * tags or an Error with the problem.
   */
  getTags(params = {}) {
    return this.api.send("GET", "v4/tags/", params);
  }

  /**
   * Get collections according to the parameters provided
   * @see {@link http://docs.bynder.apiary.io/#reference/collections/collection-operations/retrieve-collections|API Call}
   * @param {Object} [params={}] - An object containing the parameters accepted by the API to narrow the query.
   * @return {Promise} Collections - Returns a Promise that, when fulfilled, will either return an Array with the
   * collections or an Error with the problem.
   */
  getCollections(params = {}) {
    return this.api.send("GET", "v4/collections/", params);
  }

  /**
   * Get the collection information according to the id provided.
   * @see {@link http://docs.bynder.apiary.io/#reference/collections/specific-collection-operations/retrieve-specific-collection|API Call}
   * @param {Object} params={} - An object containing the id of the desired collection.
   * @param {String} params.id - The id of the desired collection.
   * @return {Promise} Collection - Returns a Promise that, when fulfilled, will either return an Object with the
   * collection or an Error with the problem.
   */
  getCollection({ id } = {}) {
    if (!id) {
      return rejectValidation("collection", "id");
    }
    return this.api.send("GET", `v4/collections/${id}/`);
  }

  /**
   * Create the collection information according to the name provided.
   * @see {@link http://docs.bynder.apiary.io/#reference/collections/specific-collection-operations/create-collection|API Call}
   * @param {Object} params={} - An object containing the id of the desired collection.
   * @param {String} params.name - The name of the desired collection.
   * @param {String} params.description - The description of the desired collection.
   * @return {Promise} Response - Returns a Promise that, when fulfilled, will either return an Object with the
   * response or an Error with the problem.
   */
  saveNewCollection(params = {}) {
    if (!params.name) {
      return rejectValidation("collection", "name");
    }
    return this.api.send("POST", "v4/collections/", params);
  }

  /**
   * Add assets to the desired collection.
   * @see {@link http://docs.bynder.apiary.io/#reference/collections/specific-collection-operations/add-asset-to-a-collection|API Call}
   * @param {Object} params={} - An object containing the id of the desired collection.
   * @param {String} params.id - The id of the shared collection.
   * @param {String} params.data - JSON-serialised list of asset ids to add.
   * @return {Promise} Response - Returns a Promise that, when fulfilled, will either return an Object with the
   * response or an Error with the problem.
   */
  addMediaToCollection({ id, data } = {}) {
    if (!id) {
      return rejectValidation("collection", "id");
    }
    if (!data) {
      return rejectValidation("collection", "data");
    }
    return this.api.send("POST", `v4/collections/${id}/media/`, {
      data: JSON.stringify(data)
    });
  }

  /**
   * Remove assets from desired collection.
   * @see {@link http://docs.bynder.apiary.io/#reference/collections/specific-collection-operations/remove-asset-from-a-collection|API Call}
   * @param {Object} params={} - An object containing the id of the desired collection and deleteIds of assets.
   * @param {String} params.id - The id of the shared collection.
   * @param {String} params.deleteIds - Asset ids to remove from the collection
   * @return {Promise} Response - Returns a Promise that, when fulfilled, will either return an Object with the
   * response or an Error with the problem.
   */
  deleteMediaFromCollection({ id, deleteIds } = {}) {
    if (!id) {
      return rejectValidation("collection", "id");
    }
    if (!deleteIds) {
      return rejectValidation("collection", "deleteIds");
    }
    return this.api.send("DELETE", `v4/collections/${id}/media/`, {
      deleteIds: Array.isArray(deleteIds) ? deleteIds.join(",") : deleteIds
    });
  }

  /**
   * Share the collection to the recipients provided.
   * @see {@link http://docs.bynder.apiary.io/#reference/collections/specific-collection-operations/share-collection|API Call}
   * @param {Object} params={} - An object containing the id of the desired collection.
   * @param {String} params.id - The id of the shared collection.
   * @param {String} params.recipients - The email addressed of the recipients.
   * @param {String} params.collectionOptions - The recipent right of the shared collection: view, edit
   * @return {Promise} Collection - Returns a Promise that, when fulfilled, will either return an Object with the
   * collection or an Error with the problem.
   */
  shareCollection({ id, ...params } = {}) {
    if (!id) {
      return rejectValidation("collection", "id");
    }
    if (!params.recipients) {
      return rejectValidation("collection", "recipients");
    }
    if (!params.collectionOptions) {
      return rejectValidation("collection", "collectionOptions");
    }

    return this.api.send("POST", `v4/collections/${id}/share/`, params);
  }

  /**
   * Get a list of brands and subbrands
   * @see {@link https://bynder.docs.apiary.io/#reference/security-roles/specific-security-profile/retrieve-brands-and-subbrands}
   * @return {Promise}
   */
  getBrands() {
    return this.api.send("GET", "v4/brands/");
  }

  /**
   * Gets the closest Amazon S3 bucket location to upload to.
   * @see {@link https://bynder.docs.apiary.io/#reference/upload-assets/1-get-closest-amazons3-upload-endpoint/get-closest-amazons3-upload-endpoint}
   * @return {Promise} Amazon S3 location url string.
   */
  getClosestUploadEndpoint() {
    return this.api.send("GET", "upload/endpoint");
  }

  /**
   * Starts the upload process. Registers a file upload with Bynder and returns authorisation information to allow
   * uploading to the Amazon S3 bucket-endpoint.
   * @see {@link https://bynder.docs.apiary.io/#reference/upload-assets/2-initialise-upload/initialise-upload}
   * @param {String} filename - filename
   * @return {Promise} Relevant S3 file information, necessary for the file upload.
   */
  initUpload(filename) {
    if (!filename) {
      return rejectValidation("upload", "filename");
    }
    return this.api.send("POST", "upload/init", { filename });
  }

  /**
   * Registers a temporary chunk in Bynder.
   * @see {@link https://bynder.docs.apiary.io/#reference/upload-assets/3-upload-file-in-chunks-and-register-every-uploaded-chunk/register-uploaded-chunk}
   * @param {Object} init - result from init upload
   * @param {Number} chunkNumber - chunk number
   * @return {Promise}
   */
  registerChunk(init, chunkNumber) {
    const { s3file, s3_filename: filename } = init;
    const { uploadid, targetid } = s3file;
    return this.api.send("POST", "v4/upload/", {
      id: uploadid,
      targetid,
      filename: `${filename}/p${chunkNumber}`,
      chunkNumber
    });
  }

  /**
   * Finalises the file upload when all chunks finished uploading and registers it in Bynder.
   * @see {@link https://bynder.docs.apiary.io/#reference/upload-assets/4-finalise-a-completely-uploaded-file/finalise-a-completely-uploaded-file}
   * @param {Object} init - Result from init upload
   * @param {String} fileName - Original file name
   * @param {Number} chunks - Number of chunks
   * @param {String} [mediaId] - Media ID of the asset the file will be added to as additional
   * @return {Promise}
   */
  finaliseUpload(init, filename, chunks, mediaId) {
    const { s3file, s3_filename: s3filename } = init;
    const { uploadid, targetid } = s3file;
    const payload = {
      targetid,
      s3_filename: `${s3filename}/p${chunks}`,
      chunks
    }
    if (mediaId) {
      const finalizeUrl = `v4/media/${mediaId}/save/additional/${uploadid}`;
      return this.api.send("POST", finalizeUrl, payload);
    } else {
      return this.api.send("POST", `v4/upload/${uploadid}/`, {...payload, original_filename: filename});
    }
  }

  /**
   * Checks if the files have finished uploading.
   * @see {@link https://bynder.docs.apiary.io/#reference/upload-assets/5-poll-processing-state-of-finalised-files/retrieve-entry-point}
   * @param {String[]} importIds - The import IDs of the files to be checked.
   * @return {Promise}
   */
  pollUploadStatus(importIds) {
    return this.api.send("GET", "v4/upload/poll/", {
      items: importIds.join(",")
    });
  }

  /**
   * Resolves once assets are uploaded, or rejects after 60 attempts with 2000ms between them
   * @param {String[]} importIds - The import IDs of the files to be checked.
   * @return {Promise}
   */
  waitForUploadDone(importIds) {
    const POLLING_INTERVAL = 2000;
    const MAX_POLLING_ATTEMPTS = typeof process === 'object'
      ? process.env.BYNDER_MAX_POLLING_ATTEMPTS || 60
      : 60;
    const pollUploadStatus = this.pollUploadStatus.bind(this);
    return new Promise((resolve, reject) => {
      let attempt = 0;
      (function checkStatus() {
        pollUploadStatus(importIds)
          .then(pollStatus => {
            if (pollStatus !== null) {
              const { itemsDone, itemsFailed } = pollStatus;
              if (itemsDone.length === importIds.length) {
                // done !
                return resolve({ itemsDone });
              }
              if (itemsFailed.length > 0) {
                // failed
                return reject({ itemsFailed });
              }
            }
            if (++attempt > MAX_POLLING_ATTEMPTS) {
              // timed out
              return reject(
                new Error(`Stopped polling after ${attempt} attempts`)
              );
            }
            return setTimeout(checkStatus, POLLING_INTERVAL);
          })
          .catch(reject);
      })();
    });
  }

  /**
   * Saves a media asset in Bynder. If media id is specified in the data a new version of the asset will be saved.
   * Otherwise a new asset will be saved.
   * @see {@link https://bynder.docs.apiary.io/#reference/upload-assets/4-finalise-a-completely-uploaded-file/save-as-a-new-asset}
   * @param {Object} data - Asset data
   * @return {Promise}
   */
  saveAsset(data) {
    const { brandId, mediaId } = data;
    if (!brandId) {
      return rejectValidation("upload", "brandId");
    }
    const saveURL = mediaId ? `v4/media/${mediaId}/save/` : "v4/media/save/";

    return this.api.send("POST", saveURL, data);
  }

  /**
   * Uploads arbirtrarily sized buffer or stream file to provided S3 endpoint in chunks and registers each chunk to Bynder.
   * Resolves the passed init result and final chunk number.
   * @param {Object} file ={} - An object containing the id of the desired collection.
   * @param {String} file.filename - The file name of the file to be saved
   * @param {Buffer|Readable} file.body - The file to be uploaded. Can be either buffer or a read stream.
   * @param {Number} file.length - The length of the file to be uploaded
   * @param {string} endpoint - S3 endpoint url
   * @param {Object} init - Result from init upload
   * @param {progressCallback} [progressCallback] - Function which is called anytime there is a progress update
   * @return {Promise}
   */
  uploadFileInChunks(file, endpoint, init, progressCallback) {
    const { body } = file;
    const bodyType = bodyTypes.get(body);
    const length = getLength(file);
    const CHUNK_SIZE = 1024 * 1024 * 5;
    const chunks = Math.ceil(length / CHUNK_SIZE);

    const registerChunk = this.registerChunk.bind(this);
    const uploadPath = init.multipart_params.key;

    const uploadChunkToS3 = (chunkData, chunkNumber) => {
      const form = new FormData();
      const params = Object.assign(init.multipart_params, {
        name: `${basename(uploadPath)}/p${chunkNumber}`,
        chunk: chunkNumber,
        chunks,
        Filename: `${uploadPath}/p${chunkNumber}`,
        key: `${uploadPath}/p${chunkNumber}`
      });
      Object.keys(params).forEach(key => {
        form.append(key, params[key]);
      });
      form.append("file", chunkData);
      let opts;
      if (typeof window !== "undefined") {
        opts = {}; // With browser based FormData headers are taken care of automatically
      } else {
        opts = {
          headers: Object.assign(form.getHeaders(), {
            "content-length": form.getLengthSync()
          })
        };
      }
      return axios.post(endpoint, form, opts);
    };

    function delay(ms) {
      return new Promise(resolve => {
        setTimeout(resolve, ms);
      });
    }

    progressCallback({
      action: 'Uploading file',
      completed: 'Initializing',
      chunksUploaded: 0,
      chunks,
    });


    // sequentially upload chunks to AWS, then register them
    function nextChunk(chunkNumber) {
      if (chunkNumber >= chunks) {
        return Promise.resolve({ init, chunkNumber });
      }
      let chunkData;
      if (bodyType === bodyTypes.STREAM) {
        // handle stream data
        chunkData = body.read(CHUNK_SIZE);
        if (chunkData === null) {
          // our read stream is not done yet reading
          // let's wait for a while...
          return delay(50).then(() => {
            progressCallback({
              action: 'Uploading file',
              completed: 'Initializing',
              chunksUploaded: chunkNumber,
              chunks,
            });
            return nextChunk(chunkNumber);
          });
        }
      } else {
        // handle buffer/blob data
        const start = chunkNumber * CHUNK_SIZE;
        const end = Math.min(start + CHUNK_SIZE, length);
        chunkData = body.slice(start, end);
      }
      const newChunkNumber = chunkNumber + 1;
      return uploadChunkToS3(chunkData, newChunkNumber)
        .then(() => {
          return registerChunk(init, newChunkNumber);
        })
        .then(() => {
          progressCallback({
            action: 'Uploading file',
            completed: 'Initializing',
            chunksUploaded: chunkNumber,
            chunks,
          });
          return nextChunk(newChunkNumber);
        });
    }
    return nextChunk(0);
  }

  /**
 * Callback for adding two numbers.
 *
 * @callback progressCallback
 * @param {Object} state={} - An object containing the progress state
 * @param {String} state.action - The next action
 * @param {String} [state.completed] - The last completed action
 * @param {Number} [state.chunks] - Total amount of chunks
 * @param {Number} state.chunksUploaded - Amount of chunks already uploaded
 */
  /**
   * Uploads an arbitrarily sized buffer or stream file and returns the uploaded asset information
   * @see {@link https://bynder.docs.apiary.io/#reference/upload-assets}
   * @param {Object} file={} - An object containing the id of the desired collection.
   * @param {String} file.filename - The file name of the file to be saved
   * @param {Buffer|Readable} file.body - The file to be uploaded. Can be either buffer or a read stream.
   * @param {Number} file.length - The length of the file to be uploaded
   * @param {Object} file.data={} - An object containing the assets' attributes
   * @param {Boolean} file.additional - Boolean that signals if the asset should be added as additional to an existing asset
   * @param {progressCallback} [progressCallback] - Function which is called anytime there is a progress update
   * @return {Promise} The information of the uploaded file, including IDs and all final file urls.
   */
  uploadFile(file, progressCallback = () => {}) {
    const { body, filename, data, additional } = file;
    const { brandId } = data;
    const bodyType = bodyTypes.get(body);
    const length = getLength(file);

    if (!brandId) {
      return rejectValidation("upload", "brandId");
    }
    if (!filename) {
      return rejectValidation("upload", "filename");
    }
    if (!body || !bodyType) {
      return rejectValidation("upload", "body");
    }
    if (!length || typeof length !== "number") {
      return rejectValidation("upload", "length");
    }
    if (additional && !data.id) {
      return rejectValidation("upload", "id");
    }

    const getClosestUploadEndpoint = this.getClosestUploadEndpoint.bind(this);
    const initUpload = this.initUpload.bind(this);
    const uploadFileInChunks = this.uploadFileInChunks.bind(this);
    const finaliseUpload = this.finaliseUpload.bind(this);
    const saveAsset = this.saveAsset.bind(this);
    const waitForUploadDone = this.waitForUploadDone.bind(this);
    let totalChunks;

    progressCallback({
      action: 'Initializing',
      chunksUploaded: 0,
    });
    return Promise.all([getClosestUploadEndpoint(), initUpload(filename)])
      .then(res => {
        const [endpoint, init] = res;
        if (!init || !init.multipart_params || !init.s3file || !init.s3_filename) {
          return Promise.reject({
            status: 0,
            message: "Upload init returned an unexpected response: missing S3 upload information (multipart_params, s3file, s3_filename). This can happen when the upload/init API call returns an empty or invalid response.",
            body: init
          });
        }
        return uploadFileInChunks(file, endpoint, init, progressCallback);
      })
      .then(uploadResponse => {
        const { init, chunkNumber } = uploadResponse;
        totalChunks = chunkNumber;
        progressCallback({
          action: 'Finalizing upload',
          completed: 'Uploading file',
          chunksUploaded: chunkNumber,
          chunks: chunkNumber,
        });
        return finaliseUpload(init, filename, chunkNumber, additional ? data.id : null);
      }).then(finalizeResponse => {
        if (additional) {
          return Promise.resolve(finalizeResponse);
        }
        const { importId } = finalizeResponse;
        return waitForUploadDone([importId]);
      })
      .then(doneResponse => {
        if (additional) {
          return Promise.resolve(doneResponse);
        }
        const { itemsDone } = doneResponse;
        const importId = itemsDone[0];
        progressCallback({
          action: 'Saving asset',
          completed: 'Finalizing upload',
          chunksUploaded: totalChunks,
          chunks: totalChunks,
        });
        return saveAsset(Object.assign(data, { importId }));
      });
  }
}

module.exports = Bynder;
