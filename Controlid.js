export default class ControlId {

    constructor(url, user, password) {
        this.url = url
        this.user = user
        this.password = password
        this.session = null
    }

    async login() {
        const response = await fetch(`${this.url}/login.fcgi`, {
            method: 'POST',
            headers: {
                'content-type': 'application/json'
            },
            body: JSON.stringify({
                login: this.user,
                password: this.password
            })
        })



        return await response.json()
    }

    async logout () {
        const response = await fetch(`${this.url}/logout.fcgi/session=${this.session}`, {
            method: 'POST',
            headers: {
                'content-type': 'application/json'
            },
        })

        return await response.json()
        
    }
}